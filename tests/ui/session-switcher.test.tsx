import chalk from "chalk";
import React, { act } from "react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { Box } from "ink";
import type { BadgeSummary } from "../../src/types/acp.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { AcpClientLike } from "../../src/ui/App.js";
import { SLASH_DRAFT_HINT, useAgentsDraft } from "../../src/ui/app/use-agents-draft.js";
import { SessionsOverlay } from "../../src/ui/app/SessionsOverlay.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { AgentsDraftBar } from "../../src/ui/AgentsDraftBar.js";
import { AgentsHeader } from "../../src/ui/AgentsHeader.js";
import { ThemeProvider } from "../../src/ui/theme.js";
import { AgentsSessionList } from "../../src/ui/AgentsSessionList.js";
import {
  AGENTS_HEADER_ROWS,
  SessionSwitcher,
  type SessionPreviewInfo,
  formatAgentsSessionCounts,
  groupAgentBadges,
} from "../../src/ui/SessionSwitcher.js";
import {
  formatAgentsGeminiQuotaLine,
  type AgentsGeminiQuotaLine,
} from "../../src/ui/quota-format.js";
import type { QuotaViewState } from "../../src/acp/quota.js";
import { pressEsc } from "../helpers/ui.js";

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

  it("does not read selection or list-window refs during render", () => {
    const switcher = readFileSync(
      new URL("../../src/ui/SessionSwitcher.tsx", import.meta.url),
      "utf8",
    );
    const selection = readFileSync(
      new URL("../../src/ui/app/use-agents-selection.ts", import.meta.url),
      "utf8",
    );

    expect(switcher).not.toContain("windowStartRef.current");
    expect(selection).not.toContain("mountedEmptyRef.current");
    expect(selection).not.toContain("lastIndexRef.current");
  });

  it("typing in the Agents draft bar does not re-render AgentsHeader or SessionSwitcher list", async () => {
    let headerRenders = 0;
    let listRenders = 0;
    let instance!: ReturnType<typeof render>;

    function AgentsDraftHarness(): React.JSX.Element {
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(
          React.Profiler,
          {
            id: "agents-header",
            onRender: () => {
              headerRenders++;
            },
          },
          React.createElement(AgentsHeader, {
            badges: makeBadges(),
            preview: { modelId: "", modeId: "default", cwd: "/repo" },
            columns: 80,
            mascotState: "idle",
          }),
        ),
        React.createElement(
          React.Profiler,
          {
            id: "agents-list",
            onRender: () => {
              listRenders++;
            },
          },
          React.createElement(AgentsSessionList, {
            lines: [
              { kind: "heading", label: "Working" },
              { kind: "open", badge: makeBadges()[0]! },
            ],
            start: 0,
            resolvedKey: "s-working",
            activeSessionId: "s-working",
            effectiveColumns: 80,
            accent: "blue",
          }),
        ),
        React.createElement(AgentsDraftBar, {
          defaultPreview: { modelId: "", modeId: "default", cwd: "/repo" },
          onSubmitPrompt: () => true,
          onActivateSelectedRow: vi.fn(),
          onClose: vi.fn(),
          onEscape: () => false,
          onActivity: vi.fn(),
        }),
      );
    }

    await act(async () => {
      instance = render(React.createElement(AgentsDraftHarness));
    });
    await act(async () => {
      instance.stdin.write("0123456789");
    });

    expect(headerRenders).toBeLessThanOrEqual(1);
    expect(listRenders).toBeLessThanOrEqual(1);
    expect(instance.lastFrame() ?? "").toContain("0123456789");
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
    expect(instance.lastFrame() ?? "").toContain("› + New session");
  });

  it("selects + New session after the only session is closed", async () => {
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
    expect(instance.lastFrame() ?? "").toContain("› + New session");
  });

  it("keeps an initially empty selection on New session after sessions arrive once the user moved", async () => {
    const onNewSession = vi.fn();
    const onSelectSession = vi.fn();
    const props = {
      activeSessionId: null,
      columns: 100,
      rows: 24,
      onSubmitPrompt: vi.fn(),
      onSelectSession,
      onNewSession,
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, { ...props, badges: [] }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          ...props,
          badges: makeBadges().slice(0, 2),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).not.toHaveBeenCalled();
  });

  it("preserves the selected row and scroll window when the badge list shrinks and grows", async () => {
    const badges: BadgeSummary[] = Array.from({ length: 10 }, (_, index) => ({
      sessionId: `s-${index}`,
      title: `Session ${index}`,
      cwd: "/repo",
      status: "idle",
      badge: "Idle",
      isActive: false,
    }));
    const props = {
      activeSessionId: "s-0",
      columns: 100,
      rows: 14,
      onSubmitPrompt: vi.fn(),
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      onCancelSession: vi.fn(),
      onCloseSession: vi.fn(),
      onClose: vi.fn(),
    };
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, { ...props, badges }),
      );
    });
    for (let index = 0; index < 9; index++) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    expect(instance.lastFrame() ?? "").toContain("› Session 9");

    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, {
          ...props,
          badges: badges.slice(0, 5),
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("› + New session");

    await act(async () => {
      instance.rerender(
        React.createElement(SessionSwitcher, { ...props, badges }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[A");
    });
    expect(instance.lastFrame() ?? "").toContain("› Session 9");
    expect((instance.lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(14);
  });

  it("windows 10 sessions at 14 rows keeping selection, footer and height in bounds", async () => {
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
          rows: 14,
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

    it("Esc twice clears the draft first, then closes", async () => {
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
      await pressEsc(instance.stdin);
      await pressEsc(instance.stdin);
      expect(onClose).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").not.toContain("› abc");
      await pressEsc(instance.stdin);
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
        "New chat with agy default · /commands to see available commands",
      );
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    });

    it("keeps the prompt row and footer visible at 15 rows with 6 sessions", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(Harness, {
            onSubmitPrompt: vi.fn(),
            rows: 15,
            badges: makeBadges(),
            hint: "Slash commands run inside a session",
            initial: "/m",
          }),
        );
      });
      const lines = (instance.lastFrame() ?? "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(15);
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
        onSubmitPrompt: (text: string) => agentsDraft.submit(text),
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
        await pressEsc(instance.stdin);
        await pressEsc(instance.stdin);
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

    it("renders header bar with Normal model tile, title, workspace, agyVersion + accountTier, counts, and compact Gemini quota above the draft bar", async () => {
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
      expect(frame).toContain("Supergravity · Agents · project");
      expect(frame).not.toContain("/home/dev/");
      expect(frame).toContain("1.5.22");
      expect(frame).toContain("Google AI Pro");
      expect(frame).toContain("3 sessions · 1 working · 1 needs input");
      const expectedQuota: AgentsGeminiQuotaLine | null =
        formatAgentsGeminiQuotaLine(sampleQuotaState);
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
      expect(frame).toContain("New chat with");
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

  it('renders "Current chat" for an unnamed session while keeping "+ New session"', async () => {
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
    expect(frame).toContain("+ New session");
  });

  it("omits redundant [Working]/[Idle] and (active) labels while keeping current indicator, step progress, and non-redundant badges", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: makeBadges(),
          activeSessionId: "s-working",
          stepProgress: { "s-working": { done: 3, total: 7 } },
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
    expect(frame).toContain("Needs input");
    expect(frame).toContain("Working");
    expect(frame).toContain("Idle");

    // Redundant group badges and cryptic (active) tag must not appear
    expect(frame).not.toContain("[Working]");
    expect(frame).not.toContain("[Idle]");
    expect(frame).not.toContain("(active)");

    // Clear minimal indicator for the current session (only once)
    expect(frame.match(/· current/g)).toHaveLength(1);
    const workingLine = frame
      .split("\n")
      .find((line) => line.includes("Fix auth"));
    expect(workingLine).toBeDefined();
    expect(workingLine).toContain("3/7");
    expect(workingLine).toContain("· current");

    // Non-redundant actionable/status badges remain visible
    expect(frame).toContain("[Needs Approval]");
    expect(frame).toContain("[Needs Input]");
    expect(frame).toContain("[Error]");
    expect(frame).toContain("[Interrupted]");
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

  describe("hover preview header and default-model draft bar", () => {
    const defaultPreview: SessionPreviewInfo = {
      modelId: "gemini-4-neon",
      modelName: "Gemini 4 Neon",
      effort: "medium",
      modeId: "accept-edits",
      modeName: "accept-edits",
      cwd: "/work/alpha",
    };

    const sessionPreviews: Record<string, SessionPreviewInfo> = {
      "s-alpha": {
        modelId: "gemini-4-neon",
        modelName: "Gemini 4 Neon",
        effort: "medium",
        modeId: "default",
        modeName: "Default",
        cwd: "/work/alpha",
        accentColor: "cyan",
      },
      "s-beta": {
        modelId: "claude-opus-5-5",
        modelName: "Claude Opus 5.5",
        effort: "high",
        modeId: "plan",
        modeName: "Plan",
        cwd: "/work/beta",
        accentColor: "magenta",
      },
    };

    const twoBadges: BadgeSummary[] = [
      {
        sessionId: "s-alpha",
        title: "Alpha chat",
        cwd: "/work/alpha",
        status: "idle",
        badge: "Idle",
        isActive: true,
      },
      {
        sessionId: "s-beta",
        title: "Beta chat",
        cwd: "/work/beta",
        status: "idle",
        badge: "Idle",
        isActive: false,
      },
    ];

    it("Moving selection between sessions dynamically updates the Agents View header (model, effort, mode, folder) and calls onHoveredPreviewChange without mutating activeSessionId", async () => {
      const onHoveredPreviewChange = vi.fn();
      const onSelectSession = vi.fn();

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges: twoBadges,
            activeSessionId: "s-alpha",
            sessionPreviews,
            defaultSessionPreview: defaultPreview,
            onHoveredPreviewChange,
            columns: 110,
            rows: 24,
            draft: "",
            onDraftChange: vi.fn(),
            onSubmitPrompt: vi.fn(),
            onSelectSession,
            onNewSession: vi.fn(),
            onCancelSession: vi.fn(),
            onCloseSession: vi.fn(),
            onClose: vi.fn(),
          }),
        );
      });

      const initialFrame = instance.lastFrame() ?? "";
      expect(initialFrame).toContain("Supergravity · Agents · alpha");
      expect(initialFrame).toContain("Gemini 4 Neon · medium · Default");
      expect(initialFrame).toContain("Neon");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(sessionPreviews["s-alpha"]);

      // Arrow down to s-beta
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });

      const nextFrame = instance.lastFrame() ?? "";
      expect(nextFrame).toContain("Supergravity · Agents · beta");
      expect(nextFrame).toContain("Claude Opus 5.5 · high · Plan");
      expect(nextFrame).toContain("Opus");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(sessionPreviews["s-beta"]);
      expect(onSelectSession).not.toHaveBeenCalled();
    });

    it("Highlighting + New session or rendering with 0 open sessions previews defaultSessionPreview cleanly without throwing", async () => {
      const onHoveredPreviewChange = vi.fn();

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges: twoBadges.slice(0, 1),
            activeSessionId: "s-alpha",
            sessionPreviews,
            defaultSessionPreview: defaultPreview,
            onHoveredPreviewChange,
            columns: 110,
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

      // Move down to + New session
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });

      const newFrame = instance.lastFrame() ?? "";
      expect(newFrame).toContain("› + New session");
      expect(newFrame).toContain("Gemini 4 Neon · medium · accept-edits");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(defaultPreview);

      await act(async () => {
        instance.unmount();
      });

      // Render with 0 open sessions
      onHoveredPreviewChange.mockClear();
      let emptyInstance!: ReturnType<typeof render>;
      await act(async () => {
        emptyInstance = render(
          React.createElement(SessionSwitcher, {
            badges: [],
            activeSessionId: null,
            defaultSessionPreview: defaultPreview,
            onHoveredPreviewChange,
            columns: 110,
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

      const emptyFrame = emptyInstance.lastFrame() ?? "";
      expect(emptyFrame).toContain("Supergravity · Agents · alpha");
      expect(emptyFrame).toContain("Gemini 4 Neon · medium · accept-edits");
      expect(emptyFrame).toContain("0 sessions");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(defaultPreview);
    });

    it("Bottom draft bar renders inside a bordered box with default-model placeholder and displays default permission mode + effort below it", async () => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges: twoBadges,
            activeSessionId: "s-alpha",
            sessionPreviews,
            defaultSessionPreview: defaultPreview,
            columns: 110,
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

      // Arrow down to s-beta (Claude Opus / Plan / high) — draft bar must still show defaultPreview
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });

      const frame = instance.lastFrame() ?? "";
      const lines = frame.split("\n");
      const draftIdx = lines.findIndex((l) =>
        l.includes("New chat with Gemini 4 Neon · /commands to see available commands"),
      );
      expect(draftIdx).toBeGreaterThan(0);
      // Rounded border immediately above and below the draft row
      expect(lines[draftIdx - 1]).toContain("╭");
      expect(lines[draftIdx + 1]).toContain("╰");
      // 1-line defaults strip directly below the bordered draft bar
      const defaultsLine = lines[draftIdx + 2] ?? "";
      expect(defaultsLine).toContain("▸▸ accept-edits");
      expect(defaultsLine).toContain("effort: medium");
    });

    it("pins a single + New session row below the divider and above the draft bar without New sessions use, and activates it via Enter or Right Arrow", async () => {
      const onNewSession = vi.fn();
      const many: BadgeSummary[] = Array.from({ length: 10 }, (_, i) => ({
        sessionId: `s-${i}`,
        title: `Session number ${i}`,
        cwd: "/repo",
        status: "idle",
        badge: "Idle",
        isActive: i === 0,
      }));

      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges: many,
            activeSessionId: "s-0",
            columns: 100,
            rows: 20,
            draft: "",
            onDraftChange: vi.fn(),
            onSubmitPrompt: vi.fn(),
            onSelectSession: vi.fn(),
            onNewSession,
            onCancelSession: vi.fn(),
            onCloseSession: vi.fn(),
            onClose: vi.fn(),
          }),
        );
      });

      const initialFrame = instance.lastFrame() ?? "";
      expect(initialFrame).not.toContain("New sessions use:");
      expect(initialFrame.match(/\+ New session/g)).toHaveLength(1);

      const lines = initialFrame.split("\n");
      const newSessionIdx = lines.findIndex((l) => l.includes("+ New session"));
      const dividerIdx = newSessionIdx - 1;
      const draftBorderIdx = lines.findIndex((l) => l.includes("New chat with")) - 1;
      expect(dividerIdx).toBeGreaterThan(0);
      expect(lines[dividerIdx]).toContain("────");
      expect(lines[dividerIdx]).not.toContain("╭");
      expect(lines[dividerIdx]).not.toContain("╰");
      expect(draftBorderIdx).toBeGreaterThan(newSessionIdx);

      // Navigate down to the last open session (9 steps from s-0 -> s-9)
      for (let i = 0; i < 9; i++) {
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
      }
      expect(instance.lastFrame() ?? "").toContain("› Session number 9");

      // One more Down moves focus from the last open session to + New session
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      expect(instance.lastFrame() ?? "").toContain("› + New session");

      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onNewSession).toHaveBeenCalledTimes(1);

      await act(async () => {
        instance.stdin.write("\u001b[C");
      });
      expect(onNewSession).toHaveBeenCalledTimes(2);
    });
  });

  describe("compact Gemini quota indicator above draft bar", () => {
    const now = 1_800_000_000_000;
    const makeMultiGroupQuota = (
      overrides: Partial<QuotaViewState> = {},
    ): QuotaViewState => ({
      enabled: true,
      loading: false,
      error: null,
      snapshot: {
        fetchedAt: now,
        groups: [
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "claude-5h",
                window: "5h",
                usedPercent: 88,
                remainingFraction: 0.12,
                usedFraction: 0.88,
                resetTime: null,
              },
              {
                id: "claude-weekly",
                window: "weekly",
                usedPercent: 95,
                remainingFraction: 0.05,
                usedFraction: 0.95,
                resetTime: null,
              },
            ],
          },
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                window: "5h",
                usedPercent: 20,
                remainingFraction: 0.8,
                usedFraction: 0.2,
                resetTime: null,
              },
              {
                id: "gemini-weekly",
                window: "weekly",
                usedPercent: 50,
                remainingFraction: 0.5,
                usedFraction: 0.5,
                resetTime: null,
              },
            ],
          },
        ],
      },
      ...overrides,
    });

    it("formatAgentsGeminiQuotaLine extracts only the Gemini group and formats the 5h and weekly buckets", () => {
      const line = formatAgentsGeminiQuotaLine(makeMultiGroupQuota(), now);
      expect(line).toEqual({
        text: "Gemini · 5h 20% · Weekly 50% used",
        percent: 50,
        dim: false,
      });
    });

    it("formatAgentsGeminiQuotaLine returns null for null, too_old, or missing Gemini group, and Quota off when disabled", () => {
      expect(formatAgentsGeminiQuotaLine(null, now)).toBeNull();
      expect(formatAgentsGeminiQuotaLine(undefined, now)).toBeNull();
      expect(
        formatAgentsGeminiQuotaLine(
          makeMultiGroupQuota({ snapshot: null, error: "too_old" }),
          now,
        ),
      ).toBeNull();
      expect(
        formatAgentsGeminiQuotaLine(
          makeMultiGroupQuota({ enabled: false }),
          now,
        ),
      ).toEqual({ text: "Quota off · /quota on", percent: 0, dim: true });
      const claudeOnly = makeMultiGroupQuota();
      claudeOnly.snapshot!.groups = [claudeOnly.snapshot!.groups[0]!];
      expect(formatAgentsGeminiQuotaLine(claudeOnly, now)).toBeNull();
    });

    it("renders the compact Gemini quota line directly above the bottom draft bar (not in header) and never displays Claude percentages", async () => {
      const quotaState = makeMultiGroupQuota({
        snapshot: {
          fetchedAt: Date.now(),
          groups: makeMultiGroupQuota().snapshot!.groups,
        },
      });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          React.createElement(SessionSwitcher, {
            badges: makeBadges().slice(0, 2),
            activeSessionId: "s-working",
            workspaceRoot: "/home/dev/project",
            modelId: "gemini-4-neon",
            quotaState,
            columns: 100,
            rows: 22,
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
      const lines = frame.split("\n");
      const draftBorderTopIdx = lines.findIndex((l) => l.includes("New chat with")) - 1;
      expect(draftBorderTopIdx).toBeGreaterThan(AGENTS_HEADER_ROWS);

      const lineAboveDraft = lines[draftBorderTopIdx - 1] ?? "";
      expect(lineAboveDraft).toContain("Gemini · 5h 20% · Weekly 50% used");

      // Not inside the top header box
      const headerText = lines.slice(0, AGENTS_HEADER_ROWS + 1).join("\n");
      expect(headerText).not.toContain("5h 20%");
      expect(headerText).not.toContain("Weekly 50%");

      // Never displays Claude/3P quota percentages
      expect(frame).not.toContain("88%");
      expect(frame).not.toContain("95%");
      expect(frame).not.toContain("Claude");
    });
  });

  describe("SessionsOverlay persisted unloaded sessions", () => {
    it("renders unloaded persisted sessions under Idle with hover preview, lazily loads on Enter, and removes on Ctrl+X x2 without touching agy", async () => {
      const { server, store, client } = createConnectedClient();
      await client.start();
      try {
        const liveId = await client.createSession("/work/repo");
        store.setActiveSession(liveId);

        const onClose = vi.fn();
        const onError = vi.fn();
        const onRemovePersistedSession = vi.fn();
        const persisted = [
          {
            sessionId: "persisted-1",
            cwd: "/work/repo",
            title: "Saved API work",
            modelId: "gemini-4-neon",
            thoughtLevel: "high",
            modeId: "plan",
          },
          {
            sessionId: "persisted-2",
            cwd: "/work/repo",
            title: "Drop me",
          },
        ];

        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(SessionsOverlay, {
              store,
              client,
              workspaceRoot: "/work/repo",
              activeSessionId: liveId,
              mascotState: "idle",
              columns: 110,
              rows: 24,
              localMeta: {},
              persistedSessions: persisted,
              onRemovePersistedSession,
              onClose,
              onError,
            }),
          );
        });

        const frame = instance.lastFrame() ?? "";
        expect(frame).toContain("Idle");
        expect(frame).toContain("Saved API work");
        expect(frame).toContain("Drop me");
        // Never calls session/list or session/load while browsing Agents view
        expect(server.requests.some((r) => r.method === "session/list")).toBe(false);
        expect(server.requests.some((r) => r.method === "session/load")).toBe(false);

        // Move down to persisted-1 -> header previews its saved model/effort/mode
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        expect(instance.lastFrame() ?? "").toContain("Gemini 4 Neon · high");

        // Move down to persisted-2 and press Ctrl+X twice -> removes persisted entry without cancel/close RPC
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\u0018");
        });
        await act(async () => {
          instance.stdin.write("\u0018");
        });
        expect(onRemovePersistedSession).toHaveBeenCalledWith("persisted-2");
        expect(server.requests.some((r) => r.method === "session/cancel")).toBe(false);
        expect(server.requests.some((r) => r.method === "session/close")).toBe(false);

        // Move up back to persisted-1 and press Enter -> lazily calls session/load + restores settings
        await act(async () => {
          instance.stdin.write("\u001b[A");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });

        await vi.waitFor(() => {
          expect(
            server.requests.some(
              (r) => r.method === "session/load" && r.params?.sessionId === "persisted-1",
            ),
          ).toBe(true);
        });
        await vi.waitFor(() => {
          expect(store.getActiveSession()?.sessionId).toBe("persisted-1");
        });
        expect(onClose).toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(server.invariantErrors).toEqual([]);
      } finally {
        await client.stop();
      }
    });
  });

  describe("nested child Builder sessions", () => {
    it("nests child Builder sessions under their parent Planner and allows selecting them via keyboard", async () => {
      const onSelectSession = vi.fn();
      const badges: BadgeSummary[] = [
        {
          sessionId: "planner-1",
          title: "Refactor API",
          cwd: "/repo",
          status: "idle",
          badge: "Idle",
          isActive: true,
          role: "planner",
        },
        {
          sessionId: "builder-1",
          title: "Edit routes",
          cwd: "/repo",
          status: "working",
          badge: "Working",
          isActive: false,
          role: "builder",
          parentSessionId: "planner-1",
        },
        {
          sessionId: "builder-orphan",
          title: "Orphan task",
          cwd: "/repo",
          status: "idle",
          badge: "Idle",
          isActive: false,
          role: "builder",
          parentSessionId: "closed-parent",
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
            activeSessionId: "planner-1",
            onSelectSession,
            onNewSession: vi.fn(),
            onCancelSession: vi.fn(),
            onCloseSession: vi.fn(),
            onClose: vi.fn(),
            columns: 90,
            rows: 24,
          }),
        );
      });

      const frame = instance.lastFrame() ?? "";
      // Builder-1 should be nested right under planner-1 (not in a separate Working group).
      expect(frame).not.toContain("\nWorking\n");
      const plannerIdx = frame.indexOf("Refactor API");
      const nestedBuilderIdx = frame.indexOf("└ Builder");
      expect(plannerIdx).toBeGreaterThan(-1);
      expect(nestedBuilderIdx).toBeGreaterThan(plannerIdx);
      expect(frame).toContain("Edit routes");
      // Orphaned builder whose parent is not open remains visible as a labeled Builder row.
      expect(frame).toContain("Builder");
      expect(frame).toContain("Orphan task");

      // Navigate down from planner-1 to nested builder-1 and press Enter to switch to it.
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSelectSession).toHaveBeenCalledWith("builder-1");
    });
  });

  describe("SessionsOverlay + New session Custom Orchestrator", () => {
    it("opens Custom Orchestrator from + New session, saves config via callback, and launches a new session without modifying the old one", async () => {
      const { server, store, client } = createConnectedClient();
      await client.start();
      try {
        const oldId = await client.createSession("/work/repo");
        store.setActiveSession(oldId);

        const onClose = vi.fn();
        const onError = vi.fn();
        const onSelectCustomOrchestrator = vi.fn();

        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(SessionsOverlay, {
              store,
              client,
              workspaceRoot: "/work/repo",
              activeSessionId: oldId,
              mascotState: "idle",
              columns: 110,
              rows: 24,
              localMeta: {},
              onSelectCustomOrchestrator,
              onClose,
              onError,
            }),
          );
        });

        // Move from oldId to "+ New session" and press Enter -> opens New session ModelPicker
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(instance.lastFrame() ?? "").toContain("New session — Select model & effort");

        // Move down to Orchestrator row (3rd item: Gemini 4 Neon, Claude Opus 5.5, Orchestrator)
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(instance.lastFrame() ?? "").toContain("Custom Orchestrator");

        // Enter Custom Orchestrator (top item)
        await act(async () => {
          instance.stdin.write("\r");
        });
        const customFrame = instance.lastFrame() ?? "";
        expect(customFrame).toContain("Planner");
        expect(customFrame).toContain("Executor");

        // Cycle Planner model right -> Claude Opus 5.5, then Tab -> Effort -> cycle right -> medium
        await act(async () => {
          instance.stdin.write("\u001b[C");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });

        await vi.waitFor(() => {
          expect(onSelectCustomOrchestrator).toHaveBeenCalledTimes(1);
        });
        expect(onSelectCustomOrchestrator).toHaveBeenCalledWith(
          expect.objectContaining({
            plannerModelId: "claude-opus-5-5",
          }),
          { saveAsDefault: false },
        );

        await vi.waitFor(() => {
          const active = store.getActiveSession();
          expect(active?.sessionId).not.toBe(oldId);
          expect(active?.modelId).toBe("claude-opus-5-5");
        });

        // Old session must not have been mutated by session/set_model
        expect(
          server.requests.some(
            (r) => r.method === "session/set_model" && r.params?.sessionId === oldId,
          ),
        ).toBe(false);
        expect(onClose).toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        expect(server.invariantErrors).toEqual([]);
      } finally {
        await client.stop();
      }
    });

    it("does not leak newSessionDefaults.effort into fixed-effort Orchestrator presets while preserving modeId", async () => {
      const { server, store, client } = createConnectedClient();
      await client.start();
      try {
        const oldId = await client.createSession("/work/repo");
        store.setActiveSession(oldId);

        const onClose = vi.fn();
        const onError = vi.fn();

        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(SessionsOverlay, {
              store,
              client,
              workspaceRoot: "/work/repo",
              activeSessionId: oldId,
              mascotState: "idle",
              columns: 110,
              rows: 24,
              localMeta: {},
              newSessionDefaults: {
                modelId: "gemini-4-neon",
                effort: "high",
                modeId: "plan",
              },
              onClose,
              onError,
            }),
          );
        });

        // Move to "+ New session" and open New session ModelPicker
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        expect(instance.lastFrame() ?? "").toContain("New session — Select model & effort");

        // Move to Orchestrator row (3rd item) and press Enter -> opens presets
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\u001b[B");
        });
        await act(async () => {
          instance.stdin.write("\r");
        });
        // Select first built-in preset (Orchestrator Neon, fixed effort)
        await act(async () => {
          instance.stdin.write("\r");
        });

        await vi.waitFor(() => {
          const active = store.getActiveSession();
          expect(active?.sessionId).not.toBe(oldId);
          expect(active?.modelId).toBe("gemini-pro-orchestrator-neon");
        });

        const newId = store.getActiveSession()!.sessionId;
        const thoughtRequests = server.requests.filter(
          (r) =>
            r.method === "session/set_config_option" &&
            r.params?.sessionId === newId &&
            r.params?.configId === "thought_level",
        );
        expect(thoughtRequests).toEqual([]);
        const modeRequests = server.requests.filter(
          (r) =>
            (r.method === "session/set_mode" &&
              r.params?.sessionId === newId &&
              r.params?.modeId === "plan") ||
            (r.method === "session/set_config_option" &&
              r.params?.sessionId === newId &&
              r.params?.configId === "mode" &&
              r.params?.value === "plan"),
        );
        expect(modeRequests).toHaveLength(1);
        expect(server.invariantErrors).toEqual([]);
      } finally {
        await client.stop();
      }
    });

    it("renders AgentsHeader and SessionSwitcher with gold Orchestrator theme and Or tile when hovering a Custom Orchestrator planner session", async () => {
      const { server, store, client } = createConnectedClient();
      await client.start();
      try {
        const plannerId = await client.createSession("/work/repo");
        store.setActiveSession(plannerId);
        store.setSessionRole(plannerId, "planner");

        const prevLevel = chalk.level;
        chalk.level = 3;
        try {
          let instance!: ReturnType<typeof render>;
          await act(async () => {
            instance = render(
              <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
                <SessionsOverlay
                  store={store}
                  client={client}
                  workspaceRoot="/work/repo"
                  activeSessionId={plannerId}
                  mascotState="idle"
                  columns={110}
                  rows={24}
                  localMeta={{}}
                  onClose={vi.fn()}
                  onError={vi.fn()}
                />
              </ThemeProvider>,
            );
          });

          const rawFrame = instance.lastFrame() ?? "";
          const plainFrame = rawFrame.replace(/\x1b\[[0-9;]*m/g, "");
          // Gold Orchestrator accent (#F5B82E -> 245;184;46) and Or tile
          expect(rawFrame).toContain("38;2;245;184;46");
          expect(plainFrame).toContain("OR");
          expect(plainFrame).toContain("Orch");
          expect(server.invariantErrors).toEqual([]);
        } finally {
          chalk.level = prevLevel;
        }
      } finally {
        await client.stop();
      }
    });
  });

});

describe("Agents view input, scrolling and loading", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("applies every arrow key and Enter that arrive in one stdin chunk", async () => {
    const onSelectSession = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: makeBadges().slice(0, 3),
          activeSessionId: "s-working",
          onSelectSession,
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    // Grouped order: s-approval, s-input, s-working, + New session.
    await act(async () => {
      instance.stdin.write("\u001b[B\u001b[B\r");
    });

    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith("s-working");
  });

  it("asks to close an idle session on Ctrl+X instead of saying its turn was cancelled", async () => {
    const idle = makeBadges().find((badge) => badge.sessionId === "s-idle")!;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionSwitcher, {
          draft: "",
          onDraftChange: vi.fn(),
          onSubmitPrompt: vi.fn(),
          badges: [idle],
          activeSessionId: null,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain('Close "Explore repo"?');
    expect(frame).toContain("Ctrl+X again");
    expect(frame).not.toContain("Turn cancelled");
  });

  it("keeps saying the turn was cancelled after the cancelled session turns idle", async () => {
    const working = makeBadges().find((badge) => badge.sessionId === "s-working")!;
    const element = (badge: BadgeSummary) =>
      React.createElement(SessionSwitcher, {
        draft: "",
        onDraftChange: vi.fn(),
        onSubmitPrompt: vi.fn(),
        badges: [badge],
        activeSessionId: null,
        onSelectSession: vi.fn(),
        onNewSession: vi.fn(),
        onCancelSession: vi.fn(),
        onCloseSession: vi.fn(),
        onClose: vi.fn(),
      });
    const instance = await act(async () => render(element(working)));
    await act(async () => {
      instance.stdin.write("\u0018");
    });
    await act(async () => {
      instance.rerender(element({ ...working, status: "idle" }));
    });
    expect(instance.lastFrame() ?? "").toContain("Turn cancelled");
  });

  it("shows how many sessions are above and below the visible list", async () => {
    const many: BadgeSummary[] = Array.from({ length: 20 }, (_, i) => ({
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
          rows: 20,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          onCancelSession: vi.fn(),
          onCloseSession: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const top = instance.lastFrame() ?? "";
    expect(top).toMatch(/↓ \d+ more/);
    expect(top).not.toMatch(/↑ \d+ more/);
    expect(top.split("\n").length).toBeLessThanOrEqual(20);

    await act(async () => {
      instance.stdin.write("\u001b[A\u001b[A");
    });
    const bottom = instance.lastFrame() ?? "";
    expect(bottom).toContain("› Session number 19");
    expect(bottom).toMatch(/↑ \d+ more/);
    expect(bottom.split("\n").length).toBeLessThanOrEqual(20);
  });

  async function renderLoadingOverlay() {
    let releaseLoad!: () => void;
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        releaseLoad = () => child.respond(msg.id!, {});
      },
    });
    await client.start();
    const liveId = await client.createSession("/work/repo");
    store.setActiveSession(liveId);
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionsOverlay, {
          store,
          client,
          workspaceRoot: "/work/repo",
          activeSessionId: liveId,
          mascotState: "idle",
          columns: 110,
          rows: 24,
          localMeta: {},
          persistedSessions: [{ sessionId: "persisted-1", cwd: "/work/repo", title: "Saved API work" }],
          onClose,
          onError: vi.fn(),
        }),
      );
    });
    const loadRequests = () => server.requests.filter((r) => r.method === "session/load").length;
    return { server, store, client, liveId, onClose, instance, loadRequests, release: () => releaseLoad() };
  }

  it('keeps the Agents view open with a Loading "<title>" notice until a saved session loads', async () => {
    const view = await renderLoadingOverlay();
    try {
      await act(async () => {
        view.instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        view.instance.stdin.write("\r");
        view.instance.stdin.write("\r");
      });
      await vi.waitFor(() => expect(view.loadRequests()).toBe(1));
      // Typing does not dismiss the notice.
      await act(async () => {
        view.instance.stdin.write("a");
      });
      expect(view.instance.lastFrame() ?? "").toContain('Loading "Saved API work"');
      expect(view.onClose).not.toHaveBeenCalled();

      await act(async () => {
        view.release();
      });
      await vi.waitFor(() => {
        expect(view.onClose).toHaveBeenCalled();
      });
      expect(view.loadRequests()).toBe(1);
      expect(view.store.getActiveSession()?.sessionId).toBe("persisted-1");
      expect(view.server.invariantErrors).toEqual([]);
    } finally {
      await view.client.stop();
    }
  });

  it("stays on the session chosen while another one was still loading", async () => {
    const view = await renderLoadingOverlay();
    try {
      await act(async () => {
        view.instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        view.instance.stdin.write("\r");
      });
      await vi.waitFor(() => expect(view.loadRequests()).toBe(1));
      await act(async () => {
        view.instance.stdin.write("\u001b[A");
      });
      await act(async () => {
        view.instance.stdin.write("\r");
      });
      await act(async () => {
        view.release();
      });
      // Let the late load and its settings restore finish.
      await new Promise((r) => setTimeout(r, 50));
      expect(view.store.getActiveSession()?.sessionId).toBe(view.liveId);
    } finally {
      await view.client.stop();
    }
  });

  describe("draft bar", () => {
    function renderDraftBar() {
      const onSubmitPrompt = vi.fn(() => true);
      const onClose = vi.fn();
      const instance = render(
        React.createElement(AgentsDraftBar, {
          defaultPreview: { modelId: "", modeId: "default", cwd: "/repo" },
          onSubmitPrompt,
          onActivateSelectedRow: vi.fn(),
          onClose,
          onEscape: () => false,
          onActivity: vi.fn(),
        }),
      );
      return { instance, onSubmitPrompt, onClose };
    }

    it("keeps every key of a chunk that types, deletes and types again", async () => {
      const bar = await act(async () => renderDraftBar());
      await act(async () => {
        bar.instance.stdin.write("ab\u007fc");
      });
      await act(async () => {
        bar.instance.stdin.write("\r");
      });
      expect(bar.onSubmitPrompt).toHaveBeenCalledWith("ac");
    });

    it.each(["\n", "\r", "\r\n"])("keeps the line breaks of a bracketed paste (%j)", async (lineBreak) => {
      const bar = await act(async () => renderDraftBar());
      await act(async () => {
        bar.instance.stdin.write(`\u001b[200~first line${lineBreak}second line\u001b[201~`);
      });
      await act(async () => {
        bar.instance.stdin.write("\r");
      });
      expect(bar.onSubmitPrompt).toHaveBeenCalledWith("first line\nsecond line");
    });

    it("clears the draft only on a second Esc", async () => {
      const bar = await act(async () => renderDraftBar());
      await act(async () => {
        bar.instance.stdin.write("keep me");
      });
      await pressEsc(bar.instance.stdin);
      const armed = bar.instance.lastFrame() ?? "";
      expect(armed).toContain("keep me");
      expect(armed).toContain("Esc again");
      await pressEsc(bar.instance.stdin);
      expect(bar.instance.lastFrame() ?? "").not.toContain("keep me");
      expect(bar.onClose).not.toHaveBeenCalled();
      await pressEsc(bar.instance.stdin);
      expect(bar.onClose).toHaveBeenCalledTimes(1);
    });

    it("shortens the command hint to fit a narrow terminal instead of cutting it", async () => {
      const frameAt = (columns: number) => {
        const instance = render(
          React.createElement(
            Box,
            { width: columns, flexDirection: "column" },
            React.createElement(AgentsDraftBar, {
              defaultPreview: { modelId: "", modeId: "default", cwd: "/repo" },
              columns,
              onSubmitPrompt: vi.fn(),
              onActivateSelectedRow: vi.fn(),
              onClose: vi.fn(),
              onEscape: () => false,
              onActivity: vi.fn(),
            }),
          ),
        );
        const frame = instance.lastFrame() ?? "";
        instance.unmount();
        return frame;
      };
      expect(frameAt(100)).toContain("/commands to see available commands");
      const narrowRow = frameAt(48).split("\n").find((line) => line.includes("New chat with")) ?? "";
      expect(narrowRow).toContain("New chat with agy default");
      expect(narrowRow).not.toContain("…");
      expect(narrowRow).toMatch(/\? (for )?help/);
    });
  });
});
