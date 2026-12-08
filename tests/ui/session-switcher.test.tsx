import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { BadgeSummary } from "../../src/types/acp.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { AcpClientLike } from "../../src/ui/App.js";
import { SLASH_DRAFT_HINT, useAgentsDraft } from "../../src/ui/app/use-agents-draft.js";
import {
  AGENTS_HEADER_ROWS,
  SessionSwitcher,
  formatAgentsSessionCounts,
  groupAgentBadges,
} from "../../src/ui/SessionSwitcher.js";
import { formatQuotaSummaryLine } from "../../src/ui/quota-format.js";
import type { QuotaViewState } from "../../src/acp/quota.js";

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

  describe("useAgentsDraft sessionless slash routing", () => {
    function DraftHarness({
      onSessionlessSlash,
    }: {
      onSessionlessSlash: (slash: { name: string; args: string; raw: string }) => "handled" | "needs_session" | "unknown";
    }): React.JSX.Element {
      const store = React.useMemo(() => new SessionStore(), []);
      const client = React.useMemo(
        () => ({ supportsImagePrompts: () => false }) as unknown as AcpClientLike,
        [],
      );
      const agentsDraft = useAgentsDraft({
        client,
        store,
        workspaceRoot: "/repo",
        defaults: null,
        closeOverlay: vi.fn(),
        onError: vi.fn(),
        restorePrompt: vi.fn(),
        onSessionlessSlash,
      });
      return React.createElement(SessionSwitcher, {
        badges: makeBadges().slice(0, 1),
        activeSessionId: null,
        draft: agentsDraft.draft,
        draftHint: agentsDraft.hint,
        onDraftChange: agentsDraft.setDraft,
        onSubmitPrompt: (text: string) => void agentsDraft.submit(text),
        onSelectSession: vi.fn(),
        onNewSession: vi.fn(),
        onCancelSession: vi.fn(),
        onCloseSession: vi.fn(),
        onClose: vi.fn(),
      });
    }

    it("clears draft for handled sessionless commands (/usage, /config) and shows hint for session-scoped commands (/compact, /fork)", async () => {
      const onSessionlessSlash = vi.fn(
        (slash: { name: string; args: string; raw: string }) =>
          slash.name === "usage" || slash.name === "config"
            ? ("handled" as const)
            : ("needs_session" as const),
      );
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(DraftHarness, { onSessionlessSlash }),
        );
      });

      for (const cmd of ["/usage", "/config"]) {
        await act(async () => {
          instance.stdin.write(cmd);
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(onSessionlessSlash).toHaveBeenCalledWith(
          expect.objectContaining({ name: cmd.slice(1) }),
        );
        const frame = instance.lastFrame() ?? "";
        expect(frame).not.toContain(`› ${cmd}`);
        expect(frame).not.toContain(SLASH_DRAFT_HINT);
      }

      for (const cmd of ["/compact", "/fork"]) {
        await act(async () => {
          instance.stdin.write(cmd);
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(onSessionlessSlash).toHaveBeenCalledWith(
          expect.objectContaining({ name: cmd.slice(1) }),
        );
        const frame = instance.lastFrame() ?? "";
        expect(frame).toContain(SLASH_DRAFT_HINT);
        // Clear draft before next command
        await act(async () => {
          instance.stdin.write("\u001b");
        });
        await new Promise((r) => setTimeout(r, 60));
      }
    });
  });

  describe("Agents header bar", () => {
    const sampleQuotaState: QuotaViewState = {
      enabled: true,
      loading: false,
      error: null,
      snapshot: {
        fetchedAt: Date.now(),
        groups: [
          {
            name: "Gemini",
            buckets: [
              {
                id: "gemini-5h",
                window: "5h",
                usedPercent: 25,
                remainingFraction: 0.75,
                usedFraction: 0.25,
                resetTime: null,
              },
            ],
          },
        ],
      },
    };

    it("formats session counts concisely", () => {
      const badges = makeBadges();
      // s-working (Working), s-approval (Needs Approval), s-input (Needs Input),
      // s-idle (Idle), s-interrupted (Interrupted), s-error (Error)
      expect(formatAgentsSessionCounts(badges)).toBe(
        "6 sessions · 1 working · 3 needs input",
      );
      expect(formatAgentsSessionCounts(badges.slice(0, 1))).toBe(
        "1 session · 1 working",
      );
      expect(formatAgentsSessionCounts([])).toBe("0 sessions");
    });

    it("renders header bar with Normal model tile, title, workspace, agyVersion + accountTier, counts, and quota", async () => {
      expect(AGENTS_HEADER_ROWS).toBe(5);
      const badges = [makeBadges()[0]!, makeBadges()[2]!, makeBadges()[3]!];
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges,
            activeSessionId: "s-working",
            workspaceRoot: "/home/dev/project",
            agyVersion: "1.5.22",
            accountTier: { name: "Google AI Pro" },
            modelId: "gemini-4-neon",
            quotaState: sampleQuotaState,
            columns: 100,
            rows: 24,
            draft: "",
            onDraftChange: vi.fn(),
            onSubmitPrompt: vi.fn(),
            onSelectSession: vi.fn(),
            onNewSession: vi.fn(),
            onCancelSession: vi.fn(),
            onCloseSession: vi.fn(),
            onClose: vi.fn(),
          }),
        );
      });

      const frame = instance.lastFrame() ?? "";
      expect(frame).toContain("Neon");
      expect(frame).toContain("Ne");
      expect(frame).toContain("Supergravity");
      expect(frame).toContain("Agents");
      expect(frame).toContain("/home/dev/project");
      expect(frame).toContain("1.5.22");
      expect(frame).toContain("Google AI Pro");
      expect(frame).toContain("3 sessions · 1 working · 1 needs input");
      const expectedQuota = formatQuotaSummaryLine(sampleQuotaState);
      expect(expectedQuota).not.toBeNull();
      expect(frame).toContain(expectedQuota!.text);
    });

    it("hides the Normal model tile on narrow terminals (columns: 45) and truncates without wrapping", async () => {
      const badges = makeBadges().slice(0, 2);
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges,
            activeSessionId: "s-working",
            workspaceRoot: "/very/long/workspace/path/for/narrow/terminal",
            agyVersion: "1.5.22",
            accountTier: { name: "Google AI Pro" },
            modelId: "gemini-4-neon",
            quotaState: sampleQuotaState,
            columns: 45,
            rows: 20,
            draft: "",
            onDraftChange: vi.fn(),
            onSubmitPrompt: vi.fn(),
            onSelectSession: vi.fn(),
            onNewSession: vi.fn(),
            onCancelSession: vi.fn(),
            onCloseSession: vi.fn(),
            onClose: vi.fn(),
          }),
        );
      });

      const frame = instance.lastFrame() ?? "";
      expect(frame).not.toContain("Neon");
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(20);
      expect(frame).toContain("Type a prompt");
      expect(frame).toContain("Esc back");
    });

    it("renders no floating genie above the list and keeps selected row and footer visible at 14 rows", async () => {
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
            badges: many,
            activeSessionId: "s-0",
            modelId: "gemini-4-neon",
            columns: 100,
            rows: 14,
            draft: "",
            onDraftChange: vi.fn(),
            onSubmitPrompt: vi.fn(),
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
      expect(frame.split("\n").length).toBeLessThanOrEqual(14);
      // No floating genie eyes/turban blocks above the header
      expect(frame).not.toContain("▀");
    });
  });

  it('renders "Current chat" for an unnamed session while keeping "+ New Session"', async () => {
    const badges: BadgeSummary[] = [
      {
        sessionId: "s-untitled",
        cwd: "/repo",
        status: "idle",
        badge: "Idle",
        isActive: true,
      },
    ];
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges,
          activeSessionId: "s-untitled",
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Current chat");
    expect(frame).toContain("+ New Session");
  });

  it("opens highlighted session or New Session on Right Arrow when draft is empty, and ignores Right Arrow when draft is non-empty", async () => {
    const onSelectSession = vi.fn();
    const onNewSession = vi.fn();
    const badges = makeBadges().slice(0, 2);

    let instance!: ReturnType<typeof render>;
    const renderWithDraft = (draft: string) =>
      React.createElement(SessionSwitcher, {
        draft,
        onDraftChange: vi.fn(),
        onSubmitPrompt: vi.fn(),
        badges,
        activeSessionId: "s-working",
        onSelectSession,
        onNewSession,
        onCancelSession: vi.fn(),
        onCloseSession: vi.fn(),
        onClose: vi.fn(),
      });

    await act(async () => {
      instance = render(renderWithDraft(""));
    });

    expect(instance.lastFrame() ?? "").toContain("→/Enter open");

    // Highlighted session (s-approval is first in grouped order)
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith("s-approval");

    // Move down twice to + New Session and press Right Arrow
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(onNewSession).toHaveBeenCalledTimes(1);

    // Non-empty draft: Right Arrow must not select or start
    await act(async () => {
      instance.rerender(renderWithDraft("hello"));
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

});
