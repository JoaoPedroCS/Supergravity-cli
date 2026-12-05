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

const pastSessions = [
  {
    sessionId: "past-1",
    cwd: "/repo",
    title: "Previous refactor",
    updatedAt: "2026-12-05T01:00:00Z",
  },
  {
    sessionId: "past-2",
    cwd: "/repo/sub",
    title: "Earlier investigation",
    updatedAt: "2026-12-04T22:00:00Z",
  },
];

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
          pastSessions,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
    expect(frame).toContain("Previous refactor");
  });

  it("navigates with arrows and activates open session, New Session, and past session on Enter", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();
    const onResumeSession = vi.fn();

    const badges = makeBadges().slice(0, 2);

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges,
          activeSessionId: "s-working",
          pastSessions,
          onSelectSession,
          onNewSession,
          onResumeSession,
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

    // Move down to first past session and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onResumeSession).toHaveBeenCalledWith("past-1", "/repo");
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
          pastSessions: [],
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
          pastSessions: [],
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
          pastSessions: [],
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
          pastSessions,
          columns: 100,
          rows: 50,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
    const pastIdx = lines.findIndex((l) => l.includes("Resume Past Session"));
    const hintIdx = lines.findIndex((l) => l.includes("↑/↓ navigate"));

    expect(openIdx).toBeGreaterThan(lastMascotLine);
    expect(newIdx).toBeGreaterThan(openIdx);
    expect(pastIdx).toBeGreaterThan(newIdx);
    expect(hintIdx).toBeGreaterThan(pastIdx);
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
          pastSessions,
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
          pastSessions,
          columns: 100,
          rows: 24,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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
          pastSessions,
          columns: 69,
          rows: 50,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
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

  it("never renders raw UUIDs in Open Sessions or Resume Past Session (#32)", async () => {
    renderedTextProps.length = 0;
    const openUuidEmpty = "0b720136-543b-4c7d-9b3e-1234567890ab";
    const openUuidPrompt = "11111111-2222-3333-4444-555555555555";
    const pastUuid = "99999999-aaaa-bbbb-cccc-dddddddddddd";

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
          pastSessions: [
            {
              sessionId: pastUuid,
              cwd: "/repo/sub",
              title: pastUuid,
              updatedAt: "2026-12-05T01:00:00Z",
            },
          ],
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain(openUuidEmpty);
    expect(frame).not.toContain(openUuidPrompt);
    expect(frame).not.toContain(pastUuid);
    expect(frame).toContain("Investigate why session titles leak UUI…");

    const placeholderTexts = renderedTextProps.filter(
      (t) => t.children === "New session",
    );
    expect(placeholderTexts.length).toBeGreaterThanOrEqual(2);
    expect(placeholderTexts.every((t) => t.dimColor === true)).toBe(true);
    expect(
      renderedTextProps.some(
        (t) =>
          t.children === "Investigate why session titles leak UUI…" &&
          t.dimColor === false,
      ),
    ).toBe(true);
  });

  it("prefers localMeta overrideTitle in both Open Sessions and Resume Past Session (#33)", async () => {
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
          pastSessions: [
            {
              sessionId: "past-1",
              cwd: "/repo",
              title: "Original Past Title",
              updatedAt: "2026-12-05T01:00:00Z",
            },
          ],
          localMeta: {
            "s-open-1": { title: "Renamed Open" },
            "past-1": { title: "Renamed Past" },
          },
          columns: 100,
          rows: 30,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Renamed Open");
    expect(frame).not.toContain("Original Open Title");
    expect(frame).toContain("Renamed Past");
    expect(frame).not.toContain("Original Past Title");
  });

  it("places initial cursor on the first past session when initialFocus='resume' and resumes it on Enter (#35)", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();
    const onResumeSession = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 2),
          activeSessionId: "s-working",
          pastSessions,
          initialFocus: "resume",
          columns: 100,
          rows: 35,
          onSelectSession,
          onNewSession,
          onResumeSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("› Previous refactor");

    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onResumeSession).toHaveBeenCalledTimes(1);
    expect(onResumeSession).toHaveBeenCalledWith("past-1", "/repo");
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(onNewSession).not.toHaveBeenCalled();
  });

  it("moves cursor to the first past session when pastSessions finish loading asynchronously under initialFocus='resume' (#35)", async () => {
    const onResumeSession = vi.fn();
    const props = {
      badges: makeBadges().slice(0, 1),
      activeSessionId: "s-working",
      pastSessions: [] as typeof pastSessions,
      initialFocus: "resume" as const,
      loadingPast: true,
      columns: 100,
      rows: 35,
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      onResumeSession,
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SessionSwitcher, props));
    });

    // While past sessions are still loading, cursor falls back safely to + New Session.
    expect(instance.lastFrame() ?? "").toContain("› + New Session");

    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          ...props,
          pastSessions,
          loadingPast: false,
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("› Previous refactor");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onResumeSession).toHaveBeenCalledWith("past-1", "/repo");
  });

  it("filters past sessions case-insensitively by resolved display title including localMeta overrides and shows empty state (#35)", async () => {
    const onResumeSession = vi.fn();
    const customPast = [
      {
        sessionId: "past-1",
        cwd: "/repo",
        title: "Original Past Title",
        updatedAt: "2026-12-05T01:00:00Z",
      },
      {
        sessionId: "past-2",
        cwd: "/repo/sub",
        title: "Database Migration",
        updatedAt: "2026-12-04T22:00:00Z",
      },
    ];

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          pastSessions: customPast,
          localMeta: {
            "past-1": { title: "Auth Overhaul" },
          },
          initialFocus: "resume",
          resumeFilter: "AUTH",
          columns: 100,
          rows: 35,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain('Resume Past Session (filter: "AUTH")');
    expect(frame).toContain("› Auth Overhaul");
    expect(frame).not.toContain("Database Migration");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onResumeSession).toHaveBeenCalledWith("past-1", "/repo");

    // Non-matching filter shows explicit empty-match message and falls back safely.
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          pastSessions: customPast,
          localMeta: {
            "past-1": { title: "Auth Overhaul" },
          },
          initialFocus: "resume",
          resumeFilter: "nonexistent",
          columns: 100,
          rows: 35,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const emptyFrame = instance.lastFrame() ?? "";
    expect(emptyFrame).toContain('Resume Past Session (filter: "nonexistent")');
    expect(emptyFrame).toContain('No past sessions matching "nonexistent"');
    expect(emptyFrame).not.toContain("Auth Overhaul");
    expect(emptyFrame).not.toContain("Database Migration");
  });

  it("preserves manual cursor navigation if user moves arrows before async pastSessions resolve (#35)", async () => {
    const props = {
      badges: makeBadges().slice(0, 1),
      activeSessionId: "s-working",
      pastSessions: [] as typeof pastSessions,
      initialFocus: "resume" as const,
      loadingPast: true,
      columns: 100,
      rows: 35,
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      onResumeSession: vi.fn(),
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SessionSwitcher, props));
    });

    // User manually moves Up onto the open session while past sessions are still loading.
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    expect(instance.lastFrame() ?? "").toContain("› Fix auth");

    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          ...props,
          pastSessions,
          loadingPast: false,
        }),
      );
    });

    // Cursor remains on the user's chosen open session rather than jumping away.
    expect(instance.lastFrame() ?? "").toContain("› Fix auth");
  });

  it("treats whitespace-only resumeFilter as unfiltered (#35)", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          pastSessions,
          initialFocus: "resume",
          resumeFilter: "   ",
          columns: 100,
          rows: 35,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Resume Past Session");
    expect(frame).not.toContain("filter:");
    expect(frame).toContain("› Previous refactor");
    expect(frame).toContain("Earlier investigation");
  });

  it("styles open session badges and past session indicators with validated localMeta accent color (#38)", async () => {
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
          pastSessions: [
            {
              sessionId: "past-colored",
              cwd: "/repo",
              title: "Colored Past",
              updatedAt: "2026-12-05T01:00:00Z",
            },
          ],
          localMeta: {
            "s-colored": { color: "magenta" },
            "s-invalid": { color: "not-valid" },
            "past-colored": { color: "yellow" },
          },
          columns: 100,
          rows: 35,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onResumeSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Colored Open");
    expect(frame).toContain("Colored Past");
    expect(frame).toContain("●");

    // Open session badge [Idle] and indicator dot use magenta; invalid color falls back to default ("green" for Idle).
    expect(
      renderedTextProps.some(
        (t) =>
          Array.isArray(t.children) &&
          t.children.join("") === "[Idle]" &&
          t.color === "magenta",
      ),
    ).toBe(true);
    expect(
      renderedTextProps.some(
        (t) => t.children === "●" && t.color === "magenta",
      ),
    ).toBe(true);
    expect(
      renderedTextProps.some(
        (t) =>
          Array.isArray(t.children) &&
          t.children.join("") === "[Idle]" &&
          t.color === "green",
      ),
    ).toBe(true);
    // Past session shows yellow indicator dot and yellow title.
    expect(
      renderedTextProps.some(
        (t) => t.children === "●" && t.color === "yellow",
      ),
    ).toBe(true);
    expect(
      renderedTextProps.some(
        (t) => t.children === "Colored Past" && t.color === "yellow",
      ),
    ).toBe(true);
  });
});
