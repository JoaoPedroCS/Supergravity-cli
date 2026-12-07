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

const {
  SessionSwitcher,
  groupAgentBadges,
  selectAgentsMascotVariant,
  AGENT_GROUP_LABELS,
} = await import("../../src/ui/SessionSwitcher.js");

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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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

    // Grouped order is s-approval (needs input), s-working, New Session.
    // Move down to the second row ("s-working") and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSession).toHaveBeenCalledWith("s-working");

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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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

  it("renders the 13-row small mascot above sections with key hints pinned at the bottom in a tall terminal", async () => {
    process.env.COLORTERM = "truecolor";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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

    expect(mascotIndices).toHaveLength(13);
    const lastMascotLine = mascotIndices[mascotIndices.length - 1]!;
    const openIdx = lines.findIndex((l) => l.includes("Working"));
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
    expect(shortFrame).toContain("+ New Session");
    expect(shortFrame).toContain("↑/↓ navigate");
    await act(async () => {
      shortTerm.unmount();
    });

    let narrow!: ReturnType<typeof render>;
    await act(async () => {
      narrow = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
    expect(narrowFrame).toContain("+ New Session");
  });

  it("never renders raw UUIDs in the Agents view (#32)", async () => {
    renderedTextProps.length = 0;
    const openUuidEmpty = "0b720136-543b-4c7d-9b3e-1234567890ab";
    const openUuidPrompt = "11111111-2222-3333-4444-555555555555";

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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

  it("prefers localMeta overrideTitle in the Agents view (#33)", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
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

  it("groups badges as needsInput, working, idle keeping store order and omitting empty groups", () => {
    const groups = groupAgentBadges(makeBadges());
    expect(groups.map((g) => g.key)).toEqual(["needsInput", "working", "idle"]);
    expect(groups[0]!.badges.map((b) => b.sessionId)).toEqual([
      "s-approval",
      "s-input",
      "s-error",
    ]);
    expect(groups[1]!.badges.map((b) => b.sessionId)).toEqual(["s-working"]);
    expect(groups[2]!.badges.map((b) => b.sessionId)).toEqual([
      "s-idle",
      "s-interrupted",
    ]);
    expect(groupAgentBadges(makeBadges().slice(0, 1)).map((g) => g.key)).toEqual([
      "working",
    ]);
    expect(groupAgentBadges([])).toEqual([]);
  });

  it("renders group headings and hides empty groups", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 100,
          rows: 40,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain(AGENT_GROUP_LABELS.working);
    expect(frame).not.toContain(AGENT_GROUP_LABELS.needsInput);
    expect(frame).not.toContain(AGENT_GROUP_LABELS.idle);
  });

  it("keeps the cursor on a session when another session is inserted above it", async () => {
    const onSelectSession = vi.fn();
    const props = {
      activeSessionId: "s-working",
      columns: 100,
      rows: 40,
      onSelectSession,
      onNewSession: vi.fn(),
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };
    const base = makeBadges();
    // order: s-working (working), s-idle (idle); cursor on s-working before any key
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          ...props,
          badges: [base[0]!, base[3]!],
        }),
      );
    });
    // s-idle becomes Needs Input: it moves above s-working
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          ...props,
          badges: [
            base[0]!,
            { ...base[3]!, badge: "Needs Input", status: "waiting_input" },
          ],
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSession).toHaveBeenCalledWith("s-working");

    // s-idle goes back to Idle: s-working (cursor) moves from index 1 to 0.
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          ...props,
          badges: [{ ...base[0]!, badge: "Needs Input", status: "waiting_input" }, base[3]!],
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSession).toHaveBeenCalledTimes(2);
    expect(onSelectSession).toHaveBeenLastCalledWith("s-working");
  });

  it("selects the item now at the old index, clamped, when the selected session disappears", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();
    const props = {
      activeSessionId: "s-0",
      columns: 100,
      rows: 40,
      onSelectSession,
      onNewSession,
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };
    const mk = (i: number): BadgeSummary => ({
      sessionId: `s-${i}`,
      title: `Session ${i}`,
      cwd: "/repo",
      status: "idle",
      badge: "Idle",
      isActive: false,
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          ...props,
          badges: [mk(0), mk(1), mk(2)],
        }),
      );
    });
    // Cursor on the middle session s-1, which disappears: s-2 is now at index 1.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(), ...props, badges: [mk(0), mk(2)] }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectSession).toHaveBeenLastCalledWith("s-2");

    // Cursor on the last session s-2, which disappears: clamp to the new last item (New Session).
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(), ...props, badges: [mk(0)] }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("› + New Session");
  });

  it("selects + New Session after the only session is closed", async () => {
    vi.useFakeTimers();
    const onNewSession = vi.fn();
    const props = {
      activeSessionId: "s-working",
      columns: 100,
      rows: 40,
      onSelectSession: vi.fn(),
      onNewSession,
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          ...props,
          badges: makeBadges().slice(0, 1),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(), ...props, badges: [] }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame() ?? "").toContain("› + New Session");
  });

  it("windows 10 sessions at 12 rows keeping selection, footer and height in bounds", async () => {
    const many: BadgeSummary[] = Array.from({ length: 10 }, (_, i) => ({
      sessionId: `s-${i}`,
      title: `Session number ${i}`,
      cwd: "/repo",
      status: "idle",
      badge: "Idle",
      isActive: false,
    }));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: many,
          activeSessionId: "s-0",
          columns: 100,
          rows: 12,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    for (let i = 0; i < 9; i++) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("› Session number 9");
    expect(frame).toContain("↑/↓ navigate");
    expect(frame.split("\n").length).toBeLessThanOrEqual(12);
  });

  it("renders the quota line and step progress when provided", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: makeBadges().slice(0, 1),
          activeSessionId: "s-working",
          columns: 100,
          rows: 40,
          stepProgress: { "s-working": { done: 2, total: 5 } },
          quotaState: {
            enabled: true,
            loading: false,
            error: null,
            snapshot: {
              fetchedAt: Date.now(),
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "a",
                      window: "5h",
                      remainingFraction: 0.58,
                      usedFraction: 0.42,
                      usedPercent: 42,
                      resetTime: null,
                    },
                  ],
                },
              ],
            },
          },
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Gem 42% used");
    expect(frame).toContain("2/5");
  });

  it("selectAgentsMascotVariant never shows the full genie with open sessions", () => {
    expect(
      selectAgentsMascotVariant({ columns: 120, rows: 60, openCount: 2, listRows: 6 }),
    ).toBe("small");
    expect(
      selectAgentsMascotVariant({ columns: 120, rows: 60, openCount: 0, listRows: 3 }),
    ).toBe("full");
    expect(
      selectAgentsMascotVariant({ columns: 120, rows: 20, openCount: 2, listRows: 6 }),
    ).toBe("none");
    expect(
      selectAgentsMascotVariant({ columns: 60, rows: 60, openCount: 2, listRows: 6 }),
    ).toBe("none");
  });

  it("renders the defaults row as a selectable item and keeps footer on 12 rows", async () => {
    const onOpenDefaults = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: makeBadges(),
          activeSessionId: "s-working",
          rows: 12,
          columns: 100,
          newSessionDefaults: { label: "agy default", enabled: true },
          onOpenDefaults,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    // 6 sessions + New + defaults rows: Up from the first row wraps to the defaults row
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("New sessions use: agy default");
    expect(frame).toContain("Esc back");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onOpenDefaults).toHaveBeenCalledTimes(1);
  });

  it("disables the defaults row when there is no template", async () => {
    const onOpenDefaults = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: [],
          activeSessionId: null,
          newSessionDefaults: { label: "agy default", enabled: false },
          onOpenDefaults,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("Open a session to choose defaults");
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onOpenDefaults).not.toHaveBeenCalled();
  });
  describe("prompt row", () => {
    function Harness(props: {
      onSubmitPrompt: (t: string) => void;
      onSelectSession?: (id: string) => void;
      onNewSession?: () => void;
      onClose?: () => void;
      hint?: string | null;
      rows?: number;
      badges?: BadgeSummary[];
      initial?: string;
    }): React.JSX.Element {
      const [draft, setDraft] = React.useState(props.initial ?? "");
      return React.createElement(SessionSwitcher, {
        badges: props.badges ?? makeBadges().slice(0, 2),
        activeSessionId: "s-working",
        draft,
        onDraftChange: setDraft,
        onSubmitPrompt: props.onSubmitPrompt,
        draftHint: props.hint ?? null,
        ...(props.rows ? { rows: props.rows, columns: 80 } : {}),
        onSelectSession: props.onSelectSession ?? vi.fn(),
        onNewSession: props.onNewSession ?? vi.fn(),
        onCancelSession: vi.fn(),
        onCloseSession: vi.fn(),
        onClose: props.onClose ?? vi.fn(),
      });
    }

    it("shows the dim placeholder and the typed draft", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(Harness, { onSubmitPrompt: vi.fn() }));
      });
      expect(instance.lastFrame() ?? "").toContain(
        "Type a prompt and press Enter to start a new session",
      );
      await act(async () => {
        instance.stdin.write("hi x");
      });
      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("› hi x");
      expect(frame).not.toContain("Type a prompt and press Enter");
      await act(async () => {
        instance.stdin.write("\u007f");
      });
      expect(instance.lastFrame() ?? "").toContain("› hi");
      expect(instance.lastFrame() ?? "").not.toContain("hi x");
    });

    it("Enter submits a non-blank draft, acts on the row when blank", async () => {
      const onSubmitPrompt = vi.fn();
      const onSelectSession = vi.fn();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, { onSubmitPrompt, onSelectSession }),
        );
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onSelectSession).toHaveBeenCalledTimes(1);
      await act(async () => {
        instance.stdin.write("explain the repo");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmitPrompt).toHaveBeenCalledWith("explain the repo");
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    });

    it("Esc clears the draft first, then closes", async () => {
      const onClose = vi.fn();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, { onSubmitPrompt: vi.fn(), onClose }),
        );
      });
      await act(async () => {
        instance.stdin.write("abc");
      });
      await act(async () => {
        instance.stdin.write("\u001b");
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(onClose).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").not.toContain("› abc");
      await act(async () => {
        instance.stdin.write("\u001b");
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("ignores SGR mouse reports instead of typing them into the draft", async () => {
      const onSubmitPrompt = vi.fn();
      const onSelectSession = vi.fn();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, { onSubmitPrompt, onSelectSession }),
        );
      });
      await act(async () => {
        instance.stdin.write("[<64;10;5M");
      });
      await act(async () => {
        instance.stdin.write("[<64;10;5M\u001b[<65;10;5M");
      });
      expect(instance.lastFrame() ?? "").toContain(
        "Type a prompt and press Enter",
      );
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    });

    it("shows the hint below the row", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, {
            onSubmitPrompt: vi.fn(),
            hint: "Slash commands run inside a session",
            initial: "/model",
          }),
        );
      });
      expect(instance.lastFrame() ?? "").toContain(
        "Slash commands run inside a session",
      );
    });

    it("keeps the prompt row and footer visible at 12 rows with 6 sessions", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, {
            onSubmitPrompt: vi.fn(),
            rows: 12,
            badges: makeBadges(),
            hint: "Slash commands run inside a session",
            initial: "/m",
          }),
        );
      });
      const lines = (instance.lastFrame() ?? "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(12);
      const frame = lines.join("\n");
      expect(frame).toContain("› /m");
      expect(frame).toContain("Slash commands run inside a session");
      expect(frame).toContain("Esc back");
    });
  });

  it("advances selection from New Session to first grouped session when sessions arrive", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: [],
          activeSessionId: null,
          onSelectSession,
          onNewSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const arriving = makeBadges().slice(0, 2);
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: arriving,
          activeSessionId: null,
          onSelectSession,
          onNewSession,
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onNewSession).not.toHaveBeenCalled();
    expect(onSelectSession).toHaveBeenCalledWith("s-approval");
  });

  it("restores selection on New sessions use after closing ModelPicker with Esc in SessionsOverlay", async () => {
    const { SessionsOverlay } = await import("../../src/ui/app/SessionsOverlay.js");
    const { SessionStore } = await import("../../src/store/session-store.js");
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession({
      sessionId: "s-1",
      cwd: "/workspace/app",
      title: "Session 1",
      status: "idle",
      modelId: "m-1",
      availableModels: [{ modelId: "m-1", name: "Model 1" }],
      modeId: "default",
      availableModes: [{ id: "default", name: "Default" }],
      thoughtLevel: "medium",
      availableThoughtLevels: [{ value: "medium", name: "Medium" }],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    });
    store.setActiveSession("s-1");
    const client = {
      createSession: vi.fn(async () => "s-new"),
      listSessions: vi.fn(async () => []),
      loadSession: vi.fn(async () => {}),
      sendPrompt: vi.fn(async () => {}),
      cancelTurn: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      setModel: vi.fn(async () => {}),
      setConfigOption: vi.fn(async () => {}),
      resolvePermission: vi.fn(),
    };
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionsOverlay, {
          store,
          client,
          workspaceRoot: "/workspace/app",
          activeSessionId: "s-1",
          mascotState: "idle",
          columns: 100,
          rows: 24,
          onClose,
          onError: vi.fn(),
        }),
      );
    });
    // Up from row 0 wraps to "New sessions use"
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    // Enter opens ModelPicker
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Model 1");
    // Esc closes ModelPicker back to SessionSwitcher
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(instance.lastFrame() ?? "").toContain("New sessions use");
    // Enter again should reopen ModelPicker (not select session s-1 and close)
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Model 1");
  });
});
