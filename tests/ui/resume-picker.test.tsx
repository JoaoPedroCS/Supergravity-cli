import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const renderedTextProps: Array<{ color?: string; children: unknown }> = [];

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  const TrackedText: typeof actual.Text = (props) => {
    renderedTextProps.push({ color: props.color, children: props.children });
    return React.createElement(actual.Text, props);
  };
  return { ...actual, Text: TrackedText };
});

const { ResumePicker } = await import("../../src/ui/ResumePicker.js");

const pastSessions = [
  { sessionId: "past-1", cwd: "/repo", title: "Previous refactor" },
  { sessionId: "past-2", cwd: "/repo/sub", title: "Earlier investigation" },
];

function mount(props: Record<string, unknown> = {}) {
  return React.createElement(ResumePicker, {
    pastSessions,
    loading: false,
    columns: 100,
    rows: 30,
    onResume: vi.fn(),
    onClose: vi.fn(),
    ...props,
  } as React.ComponentProps<typeof ResumePicker>);
}

describe("ResumePicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders title, rows with cwd, and footer; Enter resumes, Esc closes", async () => {
    const onResume = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(mount({ onResume, onClose }));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Resume Past Session");
    expect(frame).toContain("› Previous refactor");
    expect(frame).toContain("/repo/sub");
    expect(frame).toContain("↑/↓ navigate · Enter resume · Esc back");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onResume).toHaveBeenCalledWith("past-2", "/repo/sub");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((r) => setTimeout(r, 35));
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("shows loading and empty states", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(mount({ pastSessions: [], loading: true }));
    });
    expect(instance.lastFrame() ?? "").toContain("Loading past sessions…");
    await act(async () => {
      instance.rerender(mount({ pastSessions: [], loading: false }));
    });
    expect(instance.lastFrame() ?? "").toContain("No past sessions");
  });

  it("never renders raw UUIDs (#32)", async () => {
    const uuid = "99999999-aaaa-bbbb-cccc-dddddddddddd";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        mount({ pastSessions: [{ sessionId: uuid, cwd: "/repo", title: uuid }] }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain(uuid);
    expect(frame).toContain("New session");
  });

  it("prefers localMeta title (#33) and renders color pills", async () => {
    renderedTextProps.length = 0;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        mount({
          localMeta: {
            "past-1": { title: "Renamed Past", color: "yellow" },
          },
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Renamed Past");
    expect(frame).not.toContain("Previous refactor");
    expect(
      renderedTextProps.some(
        (t) => t.children === " Renamed Past " && t.color === "black",
      ),
    ).toBe(true);
  });

  it("filters case-insensitively by display title, with empty-match message (#35)", async () => {
    const onResume = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        mount({
          filter: "AUTH",
          onResume,
          localMeta: { "past-1": { title: "Auth Overhaul" } },
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain('Resume Past Session (filter: "AUTH")');
    expect(frame).toContain("› Auth Overhaul");
    expect(frame).not.toContain("Earlier investigation");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onResume).toHaveBeenCalledWith("past-1", "/repo");

    await act(async () => {
      instance.rerender(mount({ filter: "nonexistent" }));
    });
    const empty = instance.lastFrame() ?? "";
    expect(empty).toContain('No past sessions matching "nonexistent"');
  });

  it("treats whitespace-only filter as unfiltered (#35)", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(mount({ filter: "   " }));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("filter:");
    expect(frame).toContain("Earlier investigation");
  });

  it("keeps the selected row and footer visible with 30 sessions at 12 rows", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      sessionId: `p-${i + 1}`,
      cwd: "/repo",
      title: `Session number ${i + 1}`,
    }));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(mount({ pastSessions: many, rows: 12 }));
    });
    for (let i = 0; i < 29; i++) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Session number 30");
    expect(frame).toContain("↑/↓ navigate · Enter resume · Esc back");
    expect(frame).toContain("Turns made in a separate agy window appear after restarting Supergravity.");
    expect(frame.split("\n").length).toBeLessThanOrEqual(12);
  });

  it("caps each row to one terminal line at narrow columns", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        mount({
          columns: 50,
          pastSessions: [
            {
              sessionId: "long-1",
              cwd: "/very/long/path/to/some/deeply/nested/project/directory",
              title: "An extremely long session title that would normally wrap around",
            },
            { sessionId: "long-2", cwd: "/repo", title: "Short" },
          ],
        }),
        { columns: 50, rows: 30 },
      );
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    const rowLines = lines.filter(
      (l) => l.includes("extremely") || l.includes("nested") || l.includes("Short"),
    );
    expect(rowLines).toHaveLength(2);
    expect(lines.filter((l) => l.includes("›") || l.includes("Short"))).toHaveLength(2);
    const first = lines.findIndex((l) => l.includes("extremely"));
    expect(lines[first + 1]).toContain("Short");
  });
});
