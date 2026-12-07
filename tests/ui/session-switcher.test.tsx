import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { BadgeSummary } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const renderedTextProps: Array<{
  dimColor?: boolean;
  color?: string;
  children: unknown;
}> = [];

vi.mock("ink", async (importOriginal) => {
  const actual = await importOriginal<typeof import("ink")>();
  const TrackedText: typeof actual.Text = (props) => {
    renderedTextProps.push({
      dimColor: props.dimColor,
      color: props.color,
      children: props.children,
    });
    return React.createElement(actual.Text, props);
  };
  return { ...actual, Text: TrackedText };
});

const { SessionSwitcher } = await import("../../src/ui/SessionSwitcher.js");

function makeBadges(): BadgeSummary[] {
  return [
    {
      sessionId: "s-working",
      title: "Fix auth",
      cwd: "/repo",
      status: "working",
      badge: "Working",
      isActive: true,
    },
    {
      sessionId: "s-approval",
      title: "Edit config",
      cwd: "/repo",
      status: "waiting_approval",
      badge: "Needs Approval",
      isActive: false,
    },
    {
      sessionId: "s-input",
      title: "Clarify spec",
      cwd: "/repo",
      status: "waiting_input",
      badge: "Needs Input",
      isActive: false,
    },
    {
      sessionId: "s-idle",
      title: "Explore repo",
      cwd: "/repo",
      status: "idle",
      badge: "Idle",
      isActive: false,
    },
    {
      sessionId: "s-interrupted",
      title: "Cancelled run",
      cwd: "/repo",
      status: "interrupted",
      badge: "Interrupted",
      isActive: false,
    },
    {
      sessionId: "s-error",
      title: "Broken build",
      cwd: "/repo",
      status: "error",
      badge: "Error",
      isActive: false,
    },
  ];
}

describe("SessionSwitcher", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      cleanup();
    });
  });

  it("renders all open session badges and marks the active session", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges(),
          activeSessionId: "s-working",
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Working");
    expect(frame).toContain("Needs Approval");
    expect(frame).toContain("Needs Input");
    expect(frame).toContain("Idle");
    expect(frame).toContain("Interrupted");
    expect(frame).toContain("Error");
    expect(frame).toContain("Fix auth");
    expect(frame).toContain("active");
    expect(frame).toContain("New Session");
    expect(frame).not.toContain("Resume Past Session");
  });

  it("navigates with arrows and activates open session and New Session on Enter", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();

    const badges = makeBadges().slice(0, 2);

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges,
          activeSessionId: "s-working",
          onSelectSession,
          onNewSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    // Move down to second open session ("s-approval") and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSession).toHaveBeenCalledWith("s-approval");

    // Move down to New Session and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it("cancels the turn on first Ctrl+X and closes+removes on second Ctrl+X within 2s", async () => {
    vi.useFakeTimers();
    const onCancelSession = vi.fn();
    const onCloseSession = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 2),
          activeSessionId: "s-working",
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession,
          onCloseSession,
          onClose: vi.fn(),
        }),
      );
    });

    // First Ctrl+X on highlighted open session ("s-working")
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(onCancelSession).toHaveBeenCalledTimes(1);
    expect(onCancelSession).toHaveBeenCalledWith("s-working");
    expect(onCloseSession).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toMatch(/Ctrl\+X.*2s/i);

    // Second Ctrl+X within 2s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(onCloseSession).toHaveBeenCalledTimes(1);
    expect(onCloseSession).toHaveBeenCalledWith("s-working");
  });

  it("expires Ctrl+X confirmation after 2000ms", async () => {
    vi.useFakeTimers();
    const onCancelSession = vi.fn();
    const onCloseSession = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession,
          onCloseSession,
          onClose: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(onCancelSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(instance.lastFrame() ?? "").not.toMatch(/Ctrl\+X.*2s/i);

    // Next Ctrl+X starts a fresh stop+confirm cycle rather than removing
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(onCancelSession).toHaveBeenCalledTimes(2);
    expect(onCloseSession).not.toHaveBeenCalled();
  });

  it("cancels pending Ctrl+X confirmation on Esc without closing, and closes on Esc normally", async () => {
    const onCancelSession = vi.fn();
    const onCloseSession = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession,
          onCloseSession,
          onClose,
        }),
      );
    });

    // Trigger pending confirmation
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    expect(instance.lastFrame() ?? "").toMatch(/Ctrl\+X.*2s/i);

    // Esc cancels confirmation without calling onClose
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onCloseSession).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").not.toMatch(/Ctrl\+X.*2s/i);

    // Second Esc with no pending confirmation closes the switcher
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders full 24-row mascot above sections with key hints pinned at the bottom in a tall terminal", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 100,
          rows: 50,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n");
    const mascotIndices = lines
      .map((line, index) => (/[▀▄]/.test(line) ? index : -1))
      .filter((index) => index >= 0);

    expect(mascotIndices).toHaveLength(24);
    const lastMascotLine = mascotIndices[mascotIndices.length - 1]!;
    const openIdx = lines.findIndex((l) => l.includes("Open Sessions"));
    const newIdx = lines.findIndex((l) => l.includes("+ New Session"));
    const hintIdx = lines.findIndex((l) => l.includes("↑/↓ navigate"));

    expect(openIdx).toBeGreaterThan(lastMascotLine);
    expect(newIdx).toBeGreaterThan(openIdx);
    expect(hintIdx).toBeGreaterThan(newIdx);
  });

  it("falls back to the 13-row small mascot on medium terminals and hides it on short or narrow terminals", async () => {
    process.env.COLORTERM = "truecolor";
    const countMascotRows = (frame: string) =>
      frame.split("\n").filter((l) => /[▀▄]/.test(l)).length;

    let medium!: ReturnType<typeof render>;
    await act(async () => {
      medium = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    expect(countMascotRows(medium.lastFrame() ?? "")).toBe(13);
    await act(async () => {
      medium.unmount();
    });

    let shortTerm!: ReturnType<typeof render>;
    await act(async () => {
      shortTerm = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 100,
          rows: 24,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const shortFrame = shortTerm.lastFrame() ?? "";
    expect(countMascotRows(shortFrame)).toBe(0);
    expect(shortFrame).toContain("Open Sessions");
    expect(shortFrame).toContain("↑/↓ navigate");
    await act(async () => {
      shortTerm.unmount();
    });

    let narrow!: ReturnType<typeof render>;
    await act(async () => {
      narrow = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 69,
          rows: 50,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const narrowFrame = narrow.lastFrame() ?? "";
    expect(countMascotRows(narrowFrame)).toBe(0);
    expect(narrowFrame).toContain("Open Sessions");
  });

  it("never renders raw UUIDs in Open Sessions (#32)", async () => {
    renderedTextProps.length = 0;
    const openUuidEmpty = "0b720136-543b-4c7d-9b3e-1234567890ab";
    const openUuidPrompt = "11111111-2222-3333-4444-555555555555";

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: [
            {
              sessionId: openUuidEmpty,
              title: undefined,
              cwd: "/repo",
              status: "idle",
              badge: "Idle",
              isActive: false,
            },
            {
              sessionId: openUuidPrompt,
              title: openUuidPrompt,
              firstPrompt: "Investigate   why   session   titles   leak   UUIDs",
              cwd: "/repo",
              status: "working",
              badge: "Working",
              isActive: true,
            },
          ],
          activeSessionId: openUuidPrompt,
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain(openUuidEmpty);
    expect(frame).not.toContain(openUuidPrompt);
    expect(frame).toContain("Investigate why session titles leak UUI…");

    const placeholderTexts = renderedTextProps.filter(
      (t) => t.children === "New session",
    );
    expect(placeholderTexts.length).toBeGreaterThanOrEqual(1);
    expect(placeholderTexts.every((t) => t.dimColor === true)).toBe(true);
    expect(
      renderedTextProps.some(
        (t) =>
          t.children === "Investigate why session titles leak UUI…" &&
          t.dimColor === false,
      ),
    ).toBe(true);
  });

  it("prefers localMeta overrideTitle in Open Sessions (#33)", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: [
            {
              sessionId: "s-open-1",
              title: "Original Open Title",
              cwd: "/repo",
              status: "idle",
              badge: "Idle",
              isActive: true,
            },
          ],
          activeSessionId: "s-open-1",
          localMeta: {
            "s-open-1": { title: "Renamed Open" },
          },
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Renamed Open");
    expect(frame).not.toContain("Original Open Title");
  });

  it("styles open session badges with validated localMeta accent color (#38)", async () => {
    renderedTextProps.length = 0;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: [
            {
              sessionId: "s-colored",
              title: "Colored Open",
              cwd: "/repo",
              status: "idle",
              badge: "Idle",
              isActive: true,
            },
            {
              sessionId: "s-invalid",
              title: "Invalid Color Open",
              cwd: "/repo",
              status: "idle",
              badge: "Idle",
              isActive: false,
            },
          ],
          activeSessionId: "s-colored",
          localMeta: {
            "s-colored": { color: "magenta" },
            "s-invalid": { color: "not-valid" },
          },
          columns: 100,
          rows: 35,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Colored Open");
    expect(frame).not.toContain("●");
    expect(frame).toContain(" Colored Open ");

    // Badge keeps its state color (green for Idle) regardless of the session color pill.
    expect(
      renderedTextProps.some(
        (t) =>
          Array.isArray(t.children) &&
          t.children.join("") === "[Idle]" &&
          t.color === "green",
      ),
    ).toBe(true);
  });
});
