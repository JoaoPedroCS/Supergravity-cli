import { absPath, sid, wsRoot } from "../helpers/ids.js";
import { HintPreference } from "../../src/ui/hint-preference.js";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import type { BadgeSummary } from "../../src/types/acp.js";
import type { CheckoutInfo } from "../../src/acp/git-checkout.js";
import { SessionStore } from "../../src/store/session-store.js";
import { createInMemoryOpenSessionsStore } from "../../src/store/local-open-sessions.js";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { SLASH_DRAFT_HINT, useAgentsDraft } from "../../src/ui/app/use-agents-draft.js";
import { SessionsOverlay } from "../../src/ui/app/SessionsOverlay.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { flushMicrotasks, pressEsc, renderTty, waitForFrame } from "../helpers/ui.js";
import { AgentsDraftBar } from "../../src/ui/AgentsDraftBar.js";
import { AgentsHeader } from "../../src/ui/AgentsHeader.js";
import { AgentsSessionList } from "../../src/ui/AgentsSessionList.js";
import {
  AGENTS_HEADER_ROWS,
  SessionSwitcher,
  type SessionPreviewInfo,
  formatAgentsSessionCounts,
  groupAgentBadges,
} from "../../src/ui/SessionSwitcher.js";
import { QUOTA_STALE_MS, formatAgentsGeminiQuotaLine } from "../../src/ui/quota-format.js";
import type { QuotaBucket, QuotaViewState } from "../../src/acp/quota.js";
import { Box } from "ink";

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const CTRL_X = "\u0018";
const ESC = "\u001b";

function makeBadges(): BadgeSummary[] {
  const badge = (sessionId: string, title: string, status: BadgeSummary["status"], label: string, isActive = false) =>
    ({ sessionId, title, cwd: "/repo", status, badge: label, isActive }) as BadgeSummary;
  return [
    badge("s-working", "Fix auth", "working", "Working", true),
    badge("s-approval", "Edit config", "waiting_approval", "Needs Approval"),
    badge("s-input", "Clarify spec", "waiting_input", "Needs Input"),
    badge("s-idle", "Explore repo", "idle", "Idle"),
    badge("s-interrupted", "Cancelled run", "interrupted", "Interrupted"),
    badge("s-error", "Broken build", "error", "Error"),
  ];
}

const idleBadges = (count: number, title = (i: number) => `Session ${i}`): BadgeSummary[] =>
  Array.from({ length: count }, (_, i) => ({
    sessionId: sid(`s-${i}`),
    title: title(i),
    cwd: absPath("/repo"),
    status: "idle",
    badge: "Idle",
    isActive: false,
  }));

type SwitcherProps = React.ComponentProps<typeof SessionSwitcher>;

function switcherProps(over: Partial<SwitcherProps> = {}) {
  const calls: string[] = [];
  const props: SwitcherProps = {
    draft: "",
    onDraftChange: vi.fn(),
    onSubmitPrompt: vi.fn(),
    badges: makeBadges().slice(0, 2),
    activeSessionId: "s-working",
    onSelectSession: vi.fn((id: string) => calls.push(id)),
    onNewSession: vi.fn(() => calls.push("new")),
    onCancelSession: vi.fn(),
    onCloseSession: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  return { props, calls };
}

async function mountSwitcher(props: SwitcherProps) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(SessionSwitcher, props));
  });
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      await act(async () => {
        instance.stdin.write(key);
      });
    }
  };
  const rerender = async (next: SwitcherProps) => {
    await act(async () => {
      instance.rerender(React.createElement(SessionSwitcher, next));
    });
  };
  const frame = () => instance.lastFrame() ?? "";
  return { instance, press, rerender, frame };
}

async function pressEscKey(instance: ReturnType<typeof render>, fake = false) {
  if (!fake) {
    await pressEsc(instance.stdin);
    return;
  }
  await act(async () => {
    instance.stdin.write(ESC);
    await vi.advanceTimersByTimeAsync(60);
  });
}

describe("SessionSwitcher", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      cleanup();
    });
  });

  it("typing in the Agents draft bar does not re-render AgentsHeader or SessionSwitcher list", async () => {
    let headerRenders = 0;
    let listRenders = 0;
    let instance!: ReturnType<typeof render>;
    const badges = makeBadges();
    function AgentsDraftHarness(): React.JSX.Element {
      return (
        <>
          <React.Profiler id="agents-header" onRender={() => void headerRenders++}>
            <AgentsHeader
              badges={badges}
              preview={{ modelId: "", modeId: "default", cwd: "/repo" }}
              columns={80}
              mascotState="idle"
            />
          </React.Profiler>
          <React.Profiler id="agents-list" onRender={() => void listRenders++}>
            <AgentsSessionList
              lines={[
                { kind: "heading", label: "Working" },
                { kind: "open", badge: badges[0]! },
              ]}
              start={0}
              resolvedKey="s-working"
              activeSessionId="s-working"
              effectiveColumns={80}
              accent="blue"
            />
          </React.Profiler>
          <AgentsDraftBar
            defaultPreview={{ modelId: "", modeId: "default", cwd: "/repo" }}
            onSubmitPrompt={() => true}
            onActivateSelectedRow={vi.fn()}
            onMoveSelection={vi.fn()}
            onClose={vi.fn()}
            onEscape={() => false}
            onActivity={vi.fn()}
          />
        </>
      );
    }
    await act(async () => {
      instance = render(<AgentsDraftHarness />);
    });
    await act(async () => {
      instance.stdin.write("0123456789");
    });
    expect(headerRenders).toBeLessThanOrEqual(1);
    expect(listRenders).toBeLessThanOrEqual(1);
    expect(instance.lastFrame() ?? "").toContain("0123456789");
  });

  it.each([
    ["Enter on the first row opens it", "", ["\r"], ["s-approval"]],
    ["Down, Enter opens the second row", "", [DOWN, "\r"], ["s-working"]],
    ["Down, Down, Enter starts a new session", "", [DOWN, DOWN, "\r"], ["new"]],
    ["Right opens the highlighted row", "", [RIGHT], ["s-approval"]],
    ["Down, Down, Right starts a new session", "", [DOWN, DOWN, RIGHT], ["new"]],
    ["Right does nothing with a non-empty draft", "hello", [RIGHT], []],
    ["Down with a non-empty draft moves the cursor, not the selection", "x", [DOWN, "\u007f", "\r"], ["s-approval"]],
    ["a Backspace and a Down in one chunk see the emptied draft", "x", ["\u007f" + DOWN, "\r"], ["s-working"]],
  ])("%s", async (_name, draft, keys, expected) => {
    const { props, calls } = switcherProps({ draft });
    const sw = await mountSwitcher(props);
    if (draft === "") expect(sw.frame()).toContain("→/Enter open");
    await sw.press(...keys);
    expect(calls).toEqual(expected);
  });

  it("Ctrl+X cancels first, closes on a second press within 2 s, expires after 2 s, and Esc drops the pending close", async () => {
    vi.useFakeTimers();
    const { props } = switcherProps({ badges: makeBadges().slice(0, 1) });
    const sw = await mountSwitcher(props);
    const pending = /Ctrl\+X.*2s/i;

    await sw.press(CTRL_X);
    expect(props.onCancelSession).toHaveBeenCalledWith("s-working");
    expect(sw.frame()).toMatch(pending);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(sw.frame()).not.toMatch(pending);
    await sw.press(CTRL_X);
    expect(props.onCancelSession).toHaveBeenCalledTimes(2);
    expect(props.onCloseSession).not.toHaveBeenCalled();

    await pressEscKey(sw.instance, true);
    expect(sw.frame()).not.toMatch(pending);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(props.onCloseSession).not.toHaveBeenCalled();
    await pressEscKey(sw.instance, true);
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await sw.press(CTRL_X);
    expect(props.onCancelSession).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await sw.press(CTRL_X);
    expect(props.onCloseSession).toHaveBeenCalledTimes(1);
    expect(props.onCloseSession).toHaveBeenCalledWith("s-working");

    await sw.press(CTRL_X);
    expect(sw.frame()).toMatch(pending);
    await act(async () => {
      sw.instance.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("groups badges as needsInput, working, idle keeping store order and omitting empty groups", () => {
    const groups = groupAgentBadges(makeBadges());
    expect(groups.map((g) => g.key)).toEqual(["needsInput", "working", "idle"]);
    expect(groups.map((g) => g.badges.map((b) => b.sessionId))).toEqual([
      ["s-approval", "s-input", "s-error"],
      ["s-working"],
      ["s-idle", "s-interrupted"],
    ]);
    expect(groupAgentBadges(makeBadges().slice(0, 1)).map((g) => g.key)).toEqual(["working"]);
    expect(groupAgentBadges([])).toEqual([]);
  });

  const base = makeBadges();
  const asInput = (b: BadgeSummary): BadgeSummary => ({ ...b, badge: "Needs Input", status: "waiting_input" });
  const three = idleBadges(3);
  it.each<[string, Partial<SwitcherProps>, Array<string | BadgeSummary[]>, string[], string?]>([
    [
      "the cursor stays on its session when another moves above or below it",
      { badges: [base[0]!, base[3]!] },
      [[base[0]!, asInput(base[3]!)], "\r", [asInput(base[0]!), base[3]!], "\r"],
      ["s-working", "s-working"],
    ],
    [
      "a removed session selects the row now at its index, clamped to + New session",
      { badges: three, activeSessionId: "s-0" },
      [DOWN, [three[0]!, three[2]!], "\r", [three[0]!], "\r"],
      ["s-2", "new"],
      "› + New session",
    ],
    [
      "closing the only session selects + New session",
      { badges: base.slice(0, 1) },
      [CTRL_X, CTRL_X, [], "\r"],
      ["new"],
      "› + New session",
    ],
    [
      "an initially empty list keeps New session selected once the user moved",
      { badges: [], activeSessionId: null },
      [DOWN, base.slice(0, 2), "\r"],
      ["new"],
    ],
  ])("%s", async (_name, over, steps, expected, frameText) => {
    const { props, calls } = switcherProps({ columns: 100, rows: 40, ...over });
    const sw = await mountSwitcher(props);
    for (const step of steps) {
      if (typeof step === "string") await sw.press(step);
      else await sw.rerender({ ...props, badges: step });
    }
    expect(calls).toEqual(expected);
    if (frameText) expect(sw.frame()).toContain(frameText);
  });

  it("fits more sessions at 80x24 with compact chrome", async () => {
    const { props } = switcherProps({ badges: idleBadges(40), activeSessionId: "s-0", columns: 80, rows: 24 });
    const sw = await mountSwitcher(props);
    const visible = () => sw.frame().match(/Session \d+/g)?.length ?? 0;
    const standard = visible();
    await sw.rerender({ ...props, chrome: "compact" });
    expect(visible()).toBeGreaterThan(standard);
    expect(sw.frame().split("\n").length).toBeLessThanOrEqual(24);
  });

  it("gives the shortcut row and spacer back to the Agents list without hiding draft notices", async () => {
    const size = { columns: 100, rows: 24 };
    const { props } = switcherProps({
      badges: idleBadges(40),
      activeSessionId: "s-0",
      draftNotice: "Loading session",
      ...size,
    });
    const view = (show: boolean) => (
      <HintPreference value={show}>
        <SessionSwitcher {...props} />
      </HintPreference>
    );
    const tty = await renderTty(view(true), size);
    const count = (frame: string) => frame.match(/Session \d+/g)?.length ?? 0;
    try {
      const before = await waitForFrame(tty.getLastFrame, (f) => f.includes("navigate"));
      await act(async () => tty.rerender(view(false)));
      const after = await waitForFrame(
        tty.getLastFrame,
        (f) => f.includes("Loading session") && !f.includes("navigate"),
      );
      expect(count(after)).toBe(count(before) + 2);
      expect(after).not.toContain("available commands");
    } finally {
      await tty.unmount();
    }
  });

  it.each([
    [9, true],
    [10, true],
    [12, true],
    [14, false],
    [14, true],
    [15, true],
    [24, true],
  ])(
    "keeps the selected row, footer and prompt row inside %i rows as the list shrinks and grows (hint: %s)",
    async (rows, withHint) => {
      const ten = idleBadges(10);
      const { props } = switcherProps({ badges: ten, activeSessionId: "s-0", columns: 100, rows });
      const sw = await mountSwitcher(props);
      const fits = () => {
        const frame = sw.frame();
        expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
        expect(frame).toContain("↑/↓ navigate");
        return frame;
      };
      for (let i = 0; i < 9; i += 1) await sw.press(DOWN);
      expect(fits()).toContain("› Session 9");
      await sw.rerender({ ...props, badges: ten.slice(0, 5) });
      expect(fits()).toContain("› + New session");
      await sw.rerender({ ...props, badges: ten });
      await sw.press(UP);
      expect(fits()).toContain("› Session 9");

      if (!withHint) return;
      await sw.rerender({
        ...props,
        badges: makeBadges(),
        draft: "/m",
        draftHint: "Slash commands run inside a session",
      });
      const frame = sw.frame();
      expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
      for (const text of ["> /m", "Slash commands run inside a session", "Esc back"]) {
        expect(frame).toContain(text);
      }
    },
  );

  it("adds optional rows monotonically as the terminal grows from 9 to 30 rows", async () => {
    const qb = (window: "5h" | "weekly", used: number): QuotaBucket => ({
      id: `q-${window}`,
      window,
      usedPercent: used,
      remainingFraction: 1 - used / 100,
      usedFraction: used / 100,
      resetTime: null,
    });
    const quota: QuotaViewState = {
      enabled: true,
      loading: false,
      error: null,
      snapshot: {
        fetchedAt: Date.now(),
        groups: [{ name: "Gemini Models", buckets: [qb("5h", 20), qb("weekly", 50)] }],
      },
    };
    const badges = idleBadges(5, (i) => `Agent ${i}`);
    let prev: Record<string, boolean> | null = null;
    for (let rows = 9; rows <= 30; rows += 1) {
      const { props } = switcherProps({ badges, activeSessionId: "s-0", columns: 100, rows, quotaState: quota });
      const sw = await mountSwitcher(props);
      const frame = sw.frame();
      const lines = frame.split("\n");
      expect(lines.length, `rows=${rows}`).toBeLessThanOrEqual(rows);
      const footer = lines.findIndex((l) => l.includes("↑/↓ navigate"));
      const shown: Record<string, boolean> = {
        header: frame.includes("Supergravity · Agents"),
        quota: frame.includes("Gemini · 5h"),
        defaults: frame.includes("effort:"),
        divider: lines.some((l) => /^│\s*─{10,}\s*│$/.test(l)),
        spacer: footer > 0 && /^│\s*│$/.test(lines[footer - 1]!),
      };
      const listRows = lines.filter((l) => /Agent \d/.test(l)).length;
      if (shown.divider) expect(listRows, `rows=${rows}`).toBeGreaterThanOrEqual(2);
      if (Object.values(shown).some(Boolean)) expect(shown.header, `rows=${rows}`).toBe(true);
      if (prev) {
        for (const [key, was] of Object.entries(prev)) {
          if (was) expect(shown[key], `${key} at rows=${rows}`).toBe(true);
        }
      }
      prev = shown;
      sw.instance.unmount();
    }
  });

  it("gives the draft hint's row back to the list once typing hides the hint", async () => {
    const badges = idleBadges(10, (i) => `Agent ${i}`);
    const { props } = switcherProps({
      badges,
      activeSessionId: "s-0",
      columns: 100,
      rows: 12,
      draftHint: "Slash commands run inside a session",
    });
    const sw = await mountSwitcher(props);
    const listRows = () =>
      sw
        .frame()
        .split("\n")
        .filter((l) => /Agent \d/.test(l)).length;
    const before = listRows();
    expect(sw.frame()).toContain("Slash commands run inside a session");
    await sw.press("x");
    expect(sw.frame()).not.toContain("Slash commands run inside a session");
    expect(sw.frame().split("\n").length).toBeLessThanOrEqual(12);
    expect(listRows()).toBe(before + 1);
  });

  it.each([
    ["one session at 100x17", 1, 17, 0],
    ["one session at 100x12", 1, 12, 0],
    ["30 sessions at 100x24 after 15 Downs", 30, 24, 15],
  ])("keeps the Ctrl+X confirmation visible: %s", async (_name, count, rows, downs) => {
    const badges = idleBadges(count, (i) => `Agent ${i}`);
    const { props } = switcherProps({ badges, activeSessionId: "s-0", columns: 100, rows });
    const sw = await mountSwitcher(props);
    for (let i = 0; i < downs; i += 1) await sw.press(DOWN);
    await sw.press(CTRL_X);
    const frame = sw.frame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(rows);
    expect(frame).toContain(`› Agent ${downs}`);
    expect(frame).toMatch(/Ctrl\+X.*2s/i);
  });

  describe("prompt row", () => {
    function Harness(props: Partial<SwitcherProps>): React.JSX.Element {
      const [draft, setDraft] = React.useState("");
      return React.createElement(SessionSwitcher, {
        ...switcherProps(props).props,
        draft,
        onDraftChange: setDraft,
      });
    }
    const mountHarness = async (props: Partial<SwitcherProps>) => {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(<Harness {...props} />);
      });
      return instance;
    };
    const write = (instance: ReturnType<typeof render>, text: string) =>
      act(async () => {
        instance.stdin.write(text);
      });

    it("Enter submits a non-blank draft, acts on the row when blank", async () => {
      const onSubmitPrompt = vi.fn();
      const onSelectSession = vi.fn();
      const instance = await mountHarness({ onSubmitPrompt, onSelectSession });
      await write(instance, "\r");
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onSelectSession).toHaveBeenCalledTimes(1);
      await write(instance, "explain the repo");
      await write(instance, "\r");
      expect(onSubmitPrompt).toHaveBeenCalledWith("explain the repo");
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    });

    it("Esc twice clears the draft first, then Esc closes", async () => {
      const onClose = vi.fn();
      const instance = await mountHarness({ onClose });
      await write(instance, "abc");
      expect(instance.lastFrame() ?? "").toContain("> abc");
      await pressEscKey(instance);
      expect(instance.lastFrame() ?? "").toContain("> abc");
      expect(instance.lastFrame() ?? "").toContain("Esc again to clear the draft");
      await pressEscKey(instance);
      expect(instance.lastFrame() ?? "").not.toContain("> abc");
      expect(onClose).not.toHaveBeenCalled();
      await pressEscKey(instance);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("ignores SGR mouse reports instead of typing them into the draft", async () => {
      const onSubmitPrompt = vi.fn();
      const onSelectSession = vi.fn();
      const instance = await mountHarness({ onSubmitPrompt, onSelectSession });
      await write(instance, "[<64;10;5M");
      await write(instance, "[<64;10;5M\u001b[<65;10;5M");
      expect(instance.lastFrame() ?? "").toContain("New chat with agy default · /commands · @ files");
      await write(instance, "\r");
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onSelectSession).toHaveBeenCalledTimes(1);
    });
  });

  it("routes sessionless slash commands: /usage and /config clear the draft, session-scoped ones show a hint", async () => {
    const onSessionlessSlash = vi.fn((slash: { name: string }) =>
      slash.name === "usage" || slash.name === "config" ? ("handled" as const) : ("needs_session" as const),
    );
    function DraftHarness(): React.JSX.Element {
      const store = React.useMemo(() => new SessionStore(), []);
      const client = React.useMemo(() => ({ supportsImagePrompts: () => false }) as unknown as AcpClientLike, []);
      const agentsDraft = useAgentsDraft({
        client,
        store,
        launchFolder: absPath("/repo"),
        defaults: null,
        closeOverlay: vi.fn(),
        onError: vi.fn(),
        restorePrompt: vi.fn(),
        onSessionlessSlash,
      });
      return React.createElement(SessionSwitcher, {
        ...switcherProps({ badges: makeBadges().slice(0, 1), activeSessionId: null }).props,
        draft: agentsDraft.draft,
        draftHint: agentsDraft.hint,
        onDraftChange: agentsDraft.setDraft,
        onSubmitPrompt: (text: string) => agentsDraft.submit(text),
      });
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<DraftHarness />);
    });
    const submit = async (cmd: string) => {
      await act(async () => {
        instance.stdin.write(cmd);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSessionlessSlash).toHaveBeenCalledWith(expect.objectContaining({ name: cmd.slice(1) }));
      return instance.lastFrame() ?? "";
    };
    for (const cmd of ["/usage", "/config"]) {
      const frame = await submit(cmd);
      expect(frame).not.toContain(`› ${cmd}`);
      expect(frame).not.toContain(SLASH_DRAFT_HINT);
    }
    for (const cmd of ["/compact", "/fork"]) {
      expect(await submit(cmd)).toContain(SLASH_DRAFT_HINT);
      await pressEscKey(instance);
      await pressEscKey(instance);
    }
  });

  describe("Agents header bar", () => {
    it("formats session counts concisely", () => {
      expect(formatAgentsSessionCounts(makeBadges())).toBe("6 sessions · 1 working · 3 needs input");
      expect(formatAgentsSessionCounts(makeBadges().slice(0, 1))).toBe("1 session · 1 working");
      expect(formatAgentsSessionCounts([])).toBe("0 sessions");
    });

    const quotaState = (): QuotaViewState => ({
      enabled: true,
      loading: false,
      error: null,
      snapshot: {
        fetchedAt: Date.now(),
        groups: [
          { name: "Claude and GPT models", buckets: [qb("5h", 88), qb("weekly", 95)] },
          { name: "Gemini Models", buckets: [qb("5h", 20), qb("weekly", 50)] },
        ],
      },
    });
    it.each([
      [
        "100 cols: tile, title, workspace, version, tier, counts; Gemini quota above the draft bar",
        { columns: 100, rows: 22, workspaceRoot: "/home/dev/project" },
        [
          "Neon",
          "Ne",
          "Supergravity · Agents · project",
          "1.5.22",
          "Google AI Pro",
          "3 sessions · 1 working · 1 needs input",
        ],
        ["/home/dev/", "88%", "95%", "Claude"],
      ],
      [
        "45 cols: no tile, truncated without wrapping",
        { columns: 45, rows: 20, workspaceRoot: "/very/long/workspace/path/for/narrow/terminal" },
        ["New chat with", "Esc back"],
        ["Neon"],
      ],
    ])("%s", async (_name, size, shows, hides) => {
      const { props } = switcherProps({
        badges: [makeBadges()[0]!, makeBadges()[2]!, makeBadges()[3]!],
        agyVersion: "1.5.22",
        accountTier: { name: "Google AI Pro" },
        modelId: "gemini-4-neon",
        quotaState: quotaState(),
        ...size,
      });
      const sw = await mountSwitcher(props);
      const frame = sw.frame();
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(size.rows);
      for (const text of shows) expect(frame).toContain(text);
      for (const text of hides) expect(frame).not.toContain(text);
      if (size.columns === 100) {
        const draftTop = lines.findIndex((l) => l.includes("New chat with")) - 1;
        expect(draftTop).toBeGreaterThan(AGENTS_HEADER_ROWS);
        expect(lines[draftTop - 1]).toContain("Gemini · 5h 20% · Weekly 50% used");
        expect(lines.slice(0, AGENTS_HEADER_ROWS + 1).join("\n")).not.toContain("5h 20%");
      }
    });
  });

  it("labels rows without redundant [Working]/[Idle]/(active) tags, marks the current one once, and names unnamed sessions", async () => {
    const unnamed: BadgeSummary = {
      sessionId: sid("s-untitled"),
      cwd: absPath("/repo"),
      status: "idle",
      badge: "Idle",
      isActive: false,
    };
    const { props } = switcherProps({
      badges: [...makeBadges(), unnamed],
      stepProgress: { "s-working": { done: 3, total: 7 } },
      columns: 100,
      rows: 30,
    });
    const frame = (await mountSwitcher(props)).frame();
    for (const text of ["Needs input", "Working", "Idle", "Current chat", "+ New session"]) {
      expect(frame).toContain(text);
    }
    for (const text of ["[Working]", "[Idle]", "(active)"]) expect(frame).not.toContain(text);
    expect(frame.match(/· current/g)).toHaveLength(1);
    const workingLine = frame.split("\n").find((line) => line.includes("Fix auth"));
    expect(workingLine).toContain("3/7");
    expect(workingLine).toContain("· current");
    for (const text of ["[Needs Approval]", "[Needs Input]", "[Error]", "[Interrupted]"]) {
      expect(frame).toContain(text);
    }
  });

  describe("hover preview and the default-model draft bar", () => {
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
        sessionId: sid("s-alpha"),
        title: "Alpha chat",
        cwd: absPath("/work/alpha"),
        status: "idle",
        badge: "Idle",
        isActive: true,
      },
      {
        sessionId: sid("s-beta"),
        title: "Beta chat",
        cwd: absPath("/work/beta"),
        status: "idle",
        badge: "Idle",
        isActive: false,
      },
    ];

    it("the header follows the highlighted row without switching; the draft bar keeps the new-session defaults", async () => {
      const onHoveredPreviewChange = vi.fn();
      const { props } = switcherProps({
        badges: twoBadges,
        activeSessionId: "s-alpha",
        sessionPreviews,
        defaultSessionPreview: defaultPreview,
        onHoveredPreviewChange,
        columns: 110,
        rows: 24,
      });
      const sw = await mountSwitcher(props);
      expect(sw.frame()).toContain("Supergravity · Agents · alpha");
      expect(sw.frame()).toContain("Gemini 4 Neon · medium · Default");
      expect(sw.frame()).toContain("Neon");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(sessionPreviews["s-alpha"]);

      await sw.press(DOWN);
      const frame = sw.frame();
      expect(frame).toContain("Supergravity · Agents · beta");
      expect(frame).toContain("Claude Opus 5.5 · high · Plan");
      expect(frame).toContain("Opus");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(sessionPreviews["s-beta"]);
      expect(props.onSelectSession).not.toHaveBeenCalled();
      const lines = frame.split("\n");
      const draftIdx = lines.findIndex((l) => l.includes("New chat with Gemini 4 Neon · /commands · @ files"));
      expect(draftIdx).toBeGreaterThan(0);
      expect(lines[draftIdx - 1]).toContain("╭");
      expect(lines[draftIdx + 1]).toContain("╰");
      expect(lines[draftIdx + 2]).toContain("▸▸ accept-edits");
      expect(lines[draftIdx + 2]).toContain("effort: medium");

      await sw.press(DOWN);
      expect(sw.frame()).toContain("› + New session");
      expect(sw.frame()).toContain("Gemini 4 Neon · medium · accept-edits");
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(defaultPreview);

      onHoveredPreviewChange.mockClear();
      const empty = await mountSwitcher({ ...props, badges: [], activeSessionId: null });
      for (const text of ["Supergravity · Agents · alpha", "Gemini 4 Neon · medium · accept-edits", "0 sessions"]) {
        expect(empty.frame()).toContain(text);
      }
      expect(onHoveredPreviewChange).toHaveBeenLastCalledWith(defaultPreview);
    });

    it("pins one + New session row between the divider and the draft bar, opened by Enter or Right", async () => {
      const { props, calls } = switcherProps({
        badges: idleBadges(10, (i) => `Session number ${i}`).map((b, i) => ({ ...b, isActive: i === 0 })),
        activeSessionId: "s-0",
        columns: 100,
        rows: 20,
      });
      const sw = await mountSwitcher(props);
      const initial = sw.frame();
      expect(initial).not.toContain("New sessions use:");
      expect(initial.match(/\+ New session/g)).toHaveLength(1);
      const lines = initial.split("\n");
      const newIdx = lines.findIndex((l) => l.includes("+ New session"));
      const draftBorderIdx = lines.findIndex((l) => l.includes("New chat with")) - 1;
      expect(newIdx - 1).toBeGreaterThan(0);
      expect(lines[newIdx - 1]).toContain("────");
      expect(lines[newIdx - 1]).not.toMatch(/[╭╰]/);
      expect(draftBorderIdx).toBeGreaterThan(newIdx);

      for (let i = 0; i < 9; i += 1) await sw.press(DOWN);
      expect(sw.frame()).toContain("› Session number 9");
      await sw.press(DOWN);
      expect(sw.frame()).toContain("› + New session");
      await sw.press("\r", RIGHT);
      expect(calls).toEqual(["new", "new"]);
    });
  });

  const NOW = 1_800_000_000_000;
  function qb(window: "5h" | "weekly", used: number): QuotaBucket {
    return {
      id: `q-${window}`,
      window,
      usedPercent: used,
      remainingFraction: 1 - used / 100,
      usedFraction: used / 100,
      resetTime: null,
    };
  }
  const quota = (
    groups: Array<[string, QuotaBucket[]]>,
    over: Partial<QuotaViewState> = {},
    fetchedAt = NOW,
  ): QuotaViewState => ({
    enabled: true,
    loading: false,
    error: null,
    snapshot: { fetchedAt, groups: groups.map(([name, buckets]) => ({ name, buckets })) },
    ...over,
  });
  const claude: [string, QuotaBucket[]] = ["Claude and GPT models", [qb("5h", 88), qb("weekly", 95)]];
  it.each([
    [
      "Gemini only, Session and Weekly",
      quota([claude, ["Gemini Models", [qb("5h", 20), qb("weekly", 50)]]]),
      { text: "Gemini · 5h 20% · Weekly 50% used", percent: 50, dim: false },
    ],
    [
      "single 5h bucket",
      quota([["Gemini Models", [qb("5h", 82)]]]),
      { text: "Gemini · 5h 82% used", percent: 82, dim: false },
    ],
    [
      "stale snapshot: max percent, dimmed",
      quota(
        [
          ["Claude and GPT models", [qb("5h", 10)]],
          ["Gemini Models", [qb("5h", 12), qb("weekly", 96)]],
        ],
        {},
        NOW - QUOTA_STALE_MS - 1,
      ),
      { text: "Gemini · 5h 12% · Weekly 96% used", percent: 96, dim: true },
    ],
    ["quota disabled", quota([claude], { enabled: false }), { text: "Quota off · /quota on", percent: 0, dim: true }],
    ["empty Gemini group", quota([["Gemini Models", []]]), null],
    ["no Gemini group", quota([claude]), null],
    ["too old", quota([claude], { snapshot: null, error: "too_old" }), null],
    ["null", null, null],
    ["undefined", undefined, null],
  ])("formatAgentsGeminiQuotaLine: %s", (_name, state, expected) => {
    expect(formatAgentsGeminiQuotaLine(state, NOW)).toEqual(expected);
  });

  it("nests child Builder sessions under their parent Planner and allows selecting them via keyboard", async () => {
    const badges: BadgeSummary[] = [
      {
        sessionId: sid("planner-1"),
        title: "Refactor API",
        cwd: absPath("/repo"),
        status: "idle",
        badge: "Idle",
        isActive: true,
        role: "planner",
      },
      {
        sessionId: sid("builder-1"),
        title: "Edit routes",
        cwd: absPath("/repo"),
        status: "working",
        badge: "Working",
        isActive: false,
        role: "builder",
        parentSessionId: sid("planner-1"),
      },
      {
        sessionId: sid("builder-orphan"),
        title: "Orphan task",
        cwd: absPath("/repo"),
        status: "idle",
        badge: "Idle",
        isActive: false,
        role: "builder",
        parentSessionId: sid("closed-parent"),
      },
    ];
    const { props, calls } = switcherProps({ badges, activeSessionId: "planner-1", columns: 90, rows: 24 });
    const sw = await mountSwitcher(props);
    const frame = sw.frame();
    expect(frame).not.toContain("\nWorking\n");
    expect(frame.indexOf("Refactor API")).toBeGreaterThan(-1);
    expect(frame.indexOf("└ Builder")).toBeGreaterThan(frame.indexOf("Refactor API"));
    expect(frame).toContain("Edit routes");
    expect(frame).toContain("Orphan task");
    await sw.press(DOWN, "\r");
    expect(calls).toEqual(["builder-1"]);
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

    it("Esc twice clears the draft first, then closes", async () => {
      const onClose = vi.fn();
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(Harness, { onSubmitPrompt: vi.fn(), onClose }));
      });
      await act(async () => {
        instance.stdin.write("abc");
      });
      await pressEsc(instance.stdin);
      await pressEsc(instance.stdin);
      expect(onClose).not.toHaveBeenCalled();
      expect(instance.lastFrame() ?? "").not.toContain("> abc");
      await pressEsc(instance.stdin);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("compact Gemini quota indicator above draft bar", () => {
    const now = 1_800_000_000_000;

    const makeMultiGroupQuota = (overrides: Partial<QuotaViewState> = {}): QuotaViewState => ({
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
  });
});

describe("SessionsOverlay", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    while (stops.length > 0) await stops.pop()!();
  });

  async function mountOverlay(
    over: Partial<React.ComponentProps<typeof SessionsOverlay>> = {},
    setup?: (store: SessionStore, id: string) => void,
  ) {
    const { server, store, client } = createConnectedClient();
    await client.start();
    stops.push(async () => {
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const oldId = await client.createSession(absPath("/work/repo"));
    store.setActiveSession(oldId);
    setup?.(store, oldId);
    const onClose = vi.fn();
    const onError = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <SessionsOverlay
          store={store}
          client={client}
          workspaceRoot={wsRoot("/work/repo")}
          launchFolder={absPath("/work/repo")}
          activeSessionId={oldId}
          mascotState="idle"
          columns={110}
          rows={24}
          onClose={onClose}
          onError={onError}
          {...over}
        />,
      );
    });
    const press = async (...keys: string[]) => {
      for (const key of keys) {
        await act(async () => {
          instance.stdin.write(key);
        });
      }
    };
    return { server, store, client, oldId, onClose, onError, instance, press };
  }

  it("lists unloaded persisted sessions under Idle with a preview, loads one lazily on Enter, and removes one on Ctrl+X x2 without touching agy", async () => {
    const onRemovePersistedSession = vi.fn();
    const o = await mountOverlay({
      persistedSessions: [
        {
          sessionId: sid("persisted-1"),
          cwd: absPath("/work/repo"),
          title: "Saved API work",
          modelId: "gemini-4-neon",
          thoughtLevel: "high",
          modeId: "plan",
        },
        { sessionId: sid("persisted-2"), cwd: absPath("/work/repo"), title: "Drop me" },
      ],
      onRemovePersistedSession,
    });
    const called = (method: string) => o.server.requests.some((r) => r.method === method);
    for (const text of ["Idle", "Saved API work", "Drop me"]) expect(o.instance.lastFrame()).toContain(text);
    expect(called("session/list")).toBe(false);
    expect(called("session/load")).toBe(false);

    await o.press(DOWN);
    expect(o.instance.lastFrame() ?? "").toContain("Gemini 4 Neon · high");
    await o.press(DOWN, CTRL_X, CTRL_X);
    expect(onRemovePersistedSession).toHaveBeenCalledWith("persisted-2");
    expect(called("session/cancel")).toBe(false);
    expect(called("session/close")).toBe(false);

    await o.press(UP, "\r");
    await vi.waitFor(() =>
      expect(o.server.requests.some((r) => r.method === "session/load" && r.params?.sessionId === "persisted-1")).toBe(
        true,
      ),
    );
    await vi.waitFor(() => expect(o.store.getActiveSession()?.sessionId).toBe("persisted-1"));
    expect(o.onClose).toHaveBeenCalled();
    expect(o.onError).not.toHaveBeenCalled();
  });

  const newOrchestratorSession = async (o: Awaited<ReturnType<typeof mountOverlay>>) => {
    await o.press(DOWN, "\r");
    expect(o.instance.lastFrame() ?? "").toContain("New session — Select model & effort");
    await o.press(DOWN, DOWN, "\r");
  };

  it("opens Custom Orchestrator from + New session, saves config via callback, and launches a new session without modifying the old one", async () => {
    const onSelectCustomOrchestrator = vi.fn();
    const o = await mountOverlay({ onSelectCustomOrchestrator });
    await newOrchestratorSession(o);
    expect(o.instance.lastFrame() ?? "").toContain("Custom Orchestrator");
    await o.press("\r");
    expect(o.instance.lastFrame() ?? "").toContain("Planner");
    expect(o.instance.lastFrame() ?? "").toContain("Executor");
    await o.press(RIGHT, "\r");
    await vi.waitFor(() => expect(onSelectCustomOrchestrator).toHaveBeenCalledTimes(1));
    expect(onSelectCustomOrchestrator).toHaveBeenCalledWith(
      expect.objectContaining({ plannerModelId: "claude-opus-5-5" }),
      { saveAsDefault: false },
    );
    await vi.waitFor(() => {
      const active = o.store.getActiveSession();
      expect(active?.sessionId).not.toBe(o.oldId);
      expect(active?.modelId).toBe("claude-opus-5-5");
    });
    expect(o.server.requests.some((r) => r.method === "session/set_model" && r.params?.sessionId === o.oldId)).toBe(
      false,
    );
    expect(o.onClose).toHaveBeenCalled();
    expect(o.onError).not.toHaveBeenCalled();
  });

  it("does not leak newSessionDefaults.effort into fixed-effort Orchestrator presets while preserving modeId", async () => {
    const o = await mountOverlay({
      newSessionDefaults: { modelId: "gemini-4-neon", effort: "high", modeId: "plan" },
    });
    await newOrchestratorSession(o);
    await o.press("\r");
    await vi.waitFor(() => {
      const active = o.store.getActiveSession();
      expect(active?.sessionId).not.toBe(o.oldId);
      expect(active?.modelId).toBe("gemini-pro-orchestrator-neon");
    });
    const newId = o.store.getActiveSession()!.sessionId;
    const forNew = o.server.requests.filter((r) => r.params?.sessionId === newId);
    expect(
      forNew.filter((r) => r.method === "session/set_config_option" && r.params?.configId === "thought_level"),
    ).toEqual([]);
    expect(
      forNew.filter(
        (r) =>
          (r.method === "session/set_mode" && r.params?.modeId === "plan") ||
          (r.method === "session/set_config_option" && r.params?.configId === "mode" && r.params?.value === "plan"),
      ),
    ).toHaveLength(1);
  });

  it("shows the Orchestrator tile and branding when a Custom Orchestrator planner is highlighted", async () => {
    const o = await mountOverlay({}, (store, id) => store.setSessionRole(sid(id), "planner"));
    const plain = (o.instance.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("OR");
    expect(plain).toContain("Orch");
  });
});

describe("Agents view scenario (real <App /> over the fake agy)", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (stops.length > 0) await stops.pop()!();
  });

  it("updates nested activity in place and keeps attention and sharing across resize", async () => {
    const workspaceRoot = wsRoot("/workspace/app");
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: async (cwd) => ({ kind: "folder", cwd }) });
    const { server, client } = createConnectedClient({}, { store });
    await client.start();
    const planner = await client.createSession(absPath(workspaceRoot));
    const builder = await client.createSession(absPath(workspaceRoot));
    const other = await client.createSession(absPath(workspaceRoot));
    const peer = await client.createSession(absPath(workspaceRoot));
    store.setActiveSession(planner);
    store.setSessionRole(planner, "planner");
    store.setSessionRole(builder, "builder", planner);
    store.setSessionLocalTitle(planner, "Route plan");
    store.setSessionLocalTitle(builder, "Routes");
    store.setSessionLocalTitle(other, "Docs");
    store.setSessionLocalTitle(peer, "Peer");
    store.beginTurn(peer, "Active peer");
    store.beginTurn(other, "Read docs");
    store.applySessionUpdate(other, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Docs updated" },
    });
    store.completeTurn(other);
    store.beginTurn(other, "Hidden ping", { hidden: true });
    store.completeTurn(other);
    store.beginTurn(builder, "Review routes");
    store.applySessionUpdate(builder, {
      sessionUpdate: "tool_call",
      toolCallId: "t",
      title: "Inspect routes",
      status: "in_progress",
    });
    const tty = await renderTty(<App store={store} client={client} workspaceRoot={wsRoot(workspaceRoot)} />, {
      columns: 120,
      rows: 36,
    });
    stops.push(async () => {
      await tty.unmount();
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const count = server.requests.length;
    await act(async () => {
      tty.stdin.write(LEFT);
    });
    const wide = await waitForFrame(tty.getLastFrame, (f) => /Routes.*⚠/.test(f));
    expect(wide).toMatch(/└ Builder.*Routes.*⚠.*Neon.*Inspect routes/);
    expect(wide).toMatch(/Docs.*Neon.*Docs updated/);
    expect(wide).not.toContain("Hidden ping");
    store.applySessionUpdate(builder, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Checked" },
    });
    await waitForFrame(tty.getLastFrame, (f) => /Routes.*Checked/.test(f));
    store.applySessionUpdate(builder, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n\x1b]0;secret\x07路由".repeat(30) },
    });
    const updated = await waitForFrame(tty.getLastFrame, (f) => /Routes.*Checked 路由/.test(f));
    expect(updated).not.toContain("secret");
    store.setPendingPermission(builder, { sessionId: builder, toolCallId: "t", title: "Write routes", options: [] });
    await waitForFrame(tty.getLastFrame, (f) => /Routes.*Needs Approval.*Neon.*Write routes/.test(f));
    await tty.resize(40, 36);
    const narrow = await waitForFrame(tty.getLastFrame, (f) => f.includes("Routes") && !/Routes.*Neon/.test(f));
    expect(narrow).toMatch(/└.*Routes.*⚠.*Needs Approval/);
    expect(narrow).not.toContain("Write routes");
    await tty.resize(120, 36);
    await waitForFrame(tty.getLastFrame, (f) => /└ Builder.*Routes.*⚠.*Needs Approval.*Neon.*Write routes/.test(f));
    expect(server.requests).toHaveLength(count);
  });

  it("groups, previews, closes, restores lazily with saved settings, and keeps a row whose load failed", async () => {
    const workspaceRoot = wsRoot("/workspace/app");
    const openSessionsStore = createInMemoryOpenSessionsStore({
      [workspaceRoot]: [
        {
          sessionId: sid("saved-ok"),
          cwd: workspaceRoot,
          title: "Saved plan work",
          firstPrompt: "Design the API",
          modelId: "claude-opus-5-5",
          thoughtLevel: "low",
          modeId: "plan",
        },
        { sessionId: sid("saved-bad"), cwd: workspaceRoot, title: "Broken load" },
        {
          sessionId: sid("saved-warn"),
          cwd: workspaceRoot,
          title: "Warn twice",
          modelId: "claude-opus-5-5",
          modeId: "plan",
        },
      ],
    });
    const { server, store, client } = createConnectedClient({
      onSessionLoad: (msg, child) => {
        if (msg.params?.sessionId === "saved-bad") child.respondError(msg.id!, -32000, "session not found");
        else child.respond(msg.id!, {});
      },
      onMessage: (msg, child) => {
        const settings = msg.method === "session/set_model" || msg.method === "session/set_config_option";
        if (settings && msg.params?.sessionId === "saved-warn" && msg.id != null) {
          child.respondError(msg.id, -32000, "no");
          return true;
        }
        return false;
      },
    });
    await client.start();
    const front = await client.createSession(absPath(workspaceRoot));
    const waiting = await client.createSession(absPath(workspaceRoot));
    store.setSessionLocalTitle(front, "Front chat");
    store.setSessionLocalTitle(waiting, "Waiting chat");
    store.setActiveSession(front);
    store.setPendingPermission(waiting, {
      sessionId: waiting,
      toolCallId: "p1",
      title: "Run it?",
      options: [{ optionId: "a", name: "Allow", kind: "allow_once" }],
    });
    const tty = await renderTty(React.createElement(App, { store, client, workspaceRoot, openSessionsStore }), {
      columns: 120,
      rows: 36,
    });
    stops.push(async () => {
      await tty.unmount();
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    const press = async (...keys: string[]) => {
      for (const key of keys) {
        await act(async () => {
          tty.stdin.write(key);
        });
        await flushMicrotasks();
      }
    };
    const requests = (method: string, sessionId: string) =>
      server.requests.filter((r) => r.method === method && r.params?.sessionId === sessionId);
    const openAgents = async () => {
      await press(LEFT);
      return waitForFrame(tty.getLastFrame, (f) => f.includes("+ New session"));
    };
    const highlight = async (title: string) => {
      for (let i = 0; i < 10 && !tty.getLastFrame().includes(`› ${title}`); i += 1) {
        const before = tty.getLastFrame();
        await press(DOWN);
        await waitForFrame(tty.getLastFrame, (f) => f !== before);
      }
      expect(tty.getLastFrame()).toContain(`› ${title}`);
    };

    const agents = await openAgents();
    expect(agents).toMatch(/Waiting chat.*Needs Approval.*Neon.*Run it/);
    expect(agents).toMatch(/Saved plan work.*Opus.*Design the API/);
    expect(agents).not.toMatch(/Broken load.*Neon/);
    const order = ["Waiting chat", "Front chat", "Saved plan work", "Broken load", "Warn twice"].map((t) =>
      agents.indexOf(t),
    );
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(agents.indexOf("Needs input")).toBeLessThan(order[0]!);

    await highlight("Saved plan work");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Claude Opus 5.5 · low"));
    expect(store.getActiveSessionId()).toBe(front);
    expect(server.requests.some((r) => r.method === "session/load")).toBe(false);

    await press(UP, UP, UP);
    await highlight("Waiting chat");
    await press(CTRL_X);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Ctrl+X again"));
    await press(CTRL_X);
    await vi.waitFor(() => expect(requests("session/close", waiting)).toHaveLength(1));
    await vi.waitFor(() => expect(store.getSession(waiting)).toBeUndefined());

    await highlight("Broken load");
    await press("\r");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Failed to restore session"));
    expect(store.getActiveSessionId()).toBe(front);
    expect(await openAgents()).toContain("Broken load");

    await highlight("Warn twice");
    await press("\r");
    await vi.waitFor(() => expect(store.getActiveSessionId()).toBe("saved-warn"));
    const twoWarnings = /model: no · .*mode: no/;
    const banner = await waitForFrame(tty.getLastFrame, (f) => twoWarnings.test(f));
    expect(banner.split("\n").filter((l) => l.includes(": no"))).toHaveLength(1);

    await openAgents();
    await highlight("Saved plan work");
    await press("\r");
    await vi.waitFor(() => expect(store.getActiveSessionId()).toBe("saved-ok"));
    expect(requests("session/load", "saved-ok")).toHaveLength(1);
    expect(requests("session/set_model", "saved-ok").map((r) => r.params?.modelId)).toEqual(["claude-opus-5-5"]);
    const configs = requests("session/set_config_option", "saved-ok").map((r) => [r.params?.configId, r.params?.value]);
    expect(configs).toEqual(
      expect.arrayContaining([
        ["thought_level", "low"],
        ["mode", "plan"],
      ]),
    );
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
      sessionId: sid(`s-${i}`),
      title: `Session number ${i}`,
      cwd: absPath("/repo"),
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

  async function renderLoadingOverlay(held = "session/load") {
    let releaseLoad!: () => void;
    const { server, store, client } = createConnectedClient({
      onMessage: (msg, child) => {
        if (msg.method !== held) return false;
        releaseLoad = () => child.respond(msg.id!, {});
        return true;
      },
    });
    await client.start();
    const liveId = await client.createSession(absPath("/work/repo"));
    store.setActiveSession(liveId);
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(SessionsOverlay, {
          store,
          client,
          workspaceRoot: wsRoot("/work/repo"),
          launchFolder: absPath("/work/repo"),
          activeSessionId: liveId,
          mascotState: "idle",
          columns: 110,
          rows: 24,
          persistedSessions: [
            {
              sessionId: sid("persisted-1"),
              cwd: absPath("/work/repo"),
              title: "Saved API work",
              modelId: "gemini-4-helium",
              modeId: "plan",
            },
          ],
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
      expect(view.server.requests.filter((r) => r.method === "session/set_config_option")).toHaveLength(1);
      expect(view.server.invariantErrors).toEqual([]);
    } finally {
      await view.client.stop();
    }
  });

  it.each([
    ["session/load", "new"],
    ["session/load", "close"],
    ["session/set_model", "new"],
    ["session/set_model", "close"],
  ])("cancels saved restore during %s on %s", async (held, action) => {
    const view = await renderLoadingOverlay(held);
    const press = async (key: string) => {
      await act(async () => {
        view.instance.stdin.write(key);
      });
    };
    try {
      await press(DOWN);
      await press("\r");
      await vi.waitFor(() => expect(view.server.requests.some((r) => r.method === held)).toBe(true));
      if (action === "new") {
        await press(DOWN);
        await press("\r");
        expect(view.instance.lastFrame()).toContain("Select model");
      } else {
        await press(CTRL_X);
        await press(CTRL_X);
        expect(view.store.getSession(sid("persisted-1"))).toBeFalsy();
      }
      await act(async () => {
        view.release();
      });
      await flushMicrotasks();
      expect(view.server.requests.filter((r) => r.method === "session/set_config_option")).toEqual([]);
      expect(view.server.requests.filter((r) => r.method === "session/set_model")).toHaveLength(
        held === "session/load" ? 0 : 1,
      );
      expect(view.store.getActiveSessionId()).toBe(view.liveId);
      expect(view.onClose).not.toHaveBeenCalled();
      if (action === "new") expect(view.instance.lastFrame()).toContain("Select model");
    } finally {
      await view.client.stop();
      expect(view.server.invariantErrors).toEqual([]);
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
      await vi.waitFor(() => expect(view.store.getSession(sid("persisted-1"))).toBeDefined());
      await flushMicrotasks();
      expect(view.store.getActiveSession()?.sessionId).toBe(view.liveId);
      expect(view.server.requests.filter((r) => r.method === "session/set_config_option")).toHaveLength(0);
      expect(view.server.invariantErrors).toEqual([]);
    } finally {
      await view.client.stop();
    }
  });

  it("preserves a protected Alt+S stash and newer edits during pending session creation while clearing submitted drafts and ephemeral stashes", async () => {
    let releaseCreate: (() => void) | null = null;
    const { server, store, client } = createConnectedClient({
      onSessionNew: (msg, child) => {
        if (releaseCreate === null) {
          child.respond(msg.id!, { sessionId: `sess-${msg.id}` });
          return;
        }
        const release = () => child.respond(msg.id!, { sessionId: `sess-${msg.id}` });
        releaseCreate = release;
      },
    });
    await client.start();
    try {
      const existingId = await client.createSession(absPath("/work/repo"));
      store.setActiveSession(existingId);

      let storedDraft: ReturnType<NonNullable<React.ComponentProps<typeof SessionsOverlay>["draftBinding"]>["read"]> =
        null;
      const draftBinding: NonNullable<React.ComponentProps<typeof SessionsOverlay>["draftBinding"]> = {
        slotKey: () => "agents",
        read: () => storedDraft,
        write: (next) => {
          storedDraft = next;
        },
      };
      const stashRef: React.RefObject<
        ReturnType<NonNullable<React.ComponentProps<typeof SessionsOverlay>["draftBinding"]>["read"]>
      > = { current: null };
      const onClose = vi.fn();

      let overlay!: ReturnType<typeof render>;
      await act(async () => {
        overlay = render(
          <SessionsOverlay
            store={store}
            client={client}
            workspaceRoot={wsRoot("/work/repo")}
            launchFolder={absPath("/work/repo")}
            activeSessionId={existingId}
            mascotState="idle"
            columns={90}
            rows={24}
            draftBinding={draftBinding}
            stashRef={stashRef}
            onClose={onClose}
            onError={vi.fn()}
          />,
        );
      });

      // Stash with Alt+S, submit a different prompt -> submitted draft clears, protected stash survives
      await act(async () => {
        overlay.stdin.write("keep me stashed");
      });
      await act(async () => {
        overlay.stdin.write("\u001bs");
      });
      expect(stashRef.current?.value).toBe("keep me stashed");
      expect(stashRef.current?.ephemeral).toBeUndefined();

      await act(async () => {
        overlay.stdin.write("launch prompt");
      });
      await act(async () => {
        overlay.stdin.write("\r");
      });
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(draftBinding.read()).toBeNull();
      expect(stashRef.current?.value).toBe("keep me stashed");

      // Hold the next session/new so we can edit the draft while creation is pending
      releaseCreate = () => {};
      await act(async () => {
        overlay.stdin.write("first draft");
      });
      await act(async () => {
        overlay.stdin.write("\r");
      });
      await flushMicrotasks();
      await act(async () => {
        overlay.stdin.write(" + newer edit");
      });
      expect(draftBinding.read()?.value).toBe("first draft + newer edit");

      await act(async () => {
        releaseCreate?.();
      });
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
      expect(draftBinding.read()?.value).toBe("first draft + newer edit");
      expect(stashRef.current?.value).toBe("keep me stashed");

      // Ephemeral stash IS cleared on submit
      stashRef.current = { value: "ephemeral wip", cursor: 13, images: [], pastes: [], ephemeral: true };
      releaseCreate = null;
      await act(async () => {
        overlay.stdin.write("\r");
      });
      await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(3));
      expect(stashRef.current).toBeNull();
      expect(server.invariantErrors).toEqual([]);
    } finally {
      await client.stop();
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
          onMoveSelection: vi.fn(),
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

    it("edits mid-line: ← over a typo, fix it, Enter sends the corrected text", async () => {
      const bar = await act(async () => renderDraftBar());
      await act(async () => {
        bar.instance.stdin.write("fix teh bug");
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {
          bar.instance.stdin.write("\u001b[D");
        });
      }
      await act(async () => {
        bar.instance.stdin.write("\u007f\u007f");
      });
      await act(async () => {
        bar.instance.stdin.write("he");
      });
      await act(async () => {
        bar.instance.stdin.write("\r");
      });
      expect(bar.onSubmitPrompt).toHaveBeenCalledWith("fix the bug");
    });

    it.each(["", " edited"])("keeps the draft through duplicate Enter and rejection with edits %s", async (edit) => {
      let release!: (value: boolean) => void;
      const onSubmitPrompt = vi.fn(() => new Promise<boolean>((resolve) => (release = resolve)));
      const instance = render(
        React.createElement(AgentsDraftBar, {
          defaultPreview: { modelId: "", modeId: "default", cwd: "/repo" },
          onSubmitPrompt,
          onActivateSelectedRow: vi.fn(),
          onMoveSelection: vi.fn(),
          onClose: vi.fn(),
          onEscape: () => false,
          onActivity: vi.fn(),
        }),
      );
      await act(async () => {
        instance.stdin.write("keep this");
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(instance.lastFrame()).toContain("> keep this");
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
      await act(async () => {
        if (edit) instance.stdin.write(edit);
        release(false);
      });
      expect(instance.lastFrame()).toContain("> keep this" + edit);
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
              onMoveSelection: vi.fn(),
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
      expect(frameAt(100)).toContain("/commands · @ files");
      expect(frameAt(100)).not.toContain("$ skills");
      const narrowRow =
        frameAt(48)
          .split("\n")
          .find((line) => line.includes("New chat with")) ?? "";
      expect(narrowRow).toContain("New chat with agy default");
      expect(narrowRow).not.toContain("…");
      expect(narrowRow).toMatch(/\? (for )?help/);
    });
  });
});

describe("Agents rows that share a checkout", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const onGit = (toplevel: string, branch: string | null = "main", commonDir = "/repo/.git"): CheckoutInfo => ({
    kind: "git",
    cwd: toplevel,
    toplevel,
    commonDir,
    branch,
    head: "abc1234",
  });
  const row = (
    sessionId: string,
    title: string,
    checkout: CheckoutInfo | undefined,
    extra: Partial<BadgeSummary> = {},
  ): BadgeSummary => ({
    sessionId: sid(sessionId),
    title,
    cwd: absPath(checkout?.cwd ?? "/repo"),
    ...(checkout ? { checkout } : {}),
    status: "idle",
    badge: "Idle",
    isActive: false,
    ...extra,
  });
  const active = (status: "working" | "thinking" | "waiting_approval" = "working"): Partial<BadgeSummary> => ({
    status,
    badge: status === "waiting_approval" ? "Needs Approval" : "Working",
  });
  const lineOf = (frame: string, title: string) => frame.split("\n").find((l) => l.includes(title)) ?? "";

  it.each<[string, BadgeSummary[], Record<string, boolean>]>([
    [
      "two idle sessions in one checkout",
      [row("a", "Alpha", onGit("/repo")), row("b", "Beta", onGit("/repo"))],
      { Alpha: false, Beta: false },
    ],
    [
      "one working and one idle session in one checkout",
      [row("a", "Alpha", onGit("/repo"), active("working")), row("b", "Beta", onGit("/repo"))],
      { Alpha: false, Beta: true },
    ],
    [
      "one thinking and one idle session in one checkout",
      [row("a", "Alpha", onGit("/repo"), active("thinking")), row("b", "Beta", onGit("/repo"))],
      { Alpha: false, Beta: true },
    ],
    [
      "one waiting_approval and one idle session in one checkout",
      [row("a", "Alpha", onGit("/repo"), active("waiting_approval")), row("b", "Beta", onGit("/repo"))],
      { Alpha: false, Beta: true },
    ],
    [
      "two active unrelated sessions in one checkout",
      [row("a", "Alpha", onGit("/repo"), active()), row("b", "Beta", onGit("/repo"), active())],
      { Alpha: true, Beta: true },
    ],
    [
      "a waiting_input peer does not count as active",
      [
        row("a", "Alpha", onGit("/repo"), { status: "waiting_input", badge: "Needs Input" }),
        row("b", "Beta", onGit("/repo")),
      ],
      { Alpha: false, Beta: false },
    ],
    [
      "a Planner and its active Builder",
      [
        row("p", "Plan", onGit("/repo"), { role: "planner" }),
        row("k", "Kid", onGit("/repo"), { ...active(), role: "builder", parentSessionId: sid("p") }),
      ],
      { Plan: false, Kid: false },
    ],
    [
      "a team with an active Builder and an idle unrelated session",
      [
        row("p", "Plan", onGit("/repo"), { role: "planner" }),
        row("k", "Kid", onGit("/repo"), { ...active(), role: "builder", parentSessionId: sid("p") }),
        row("o", "Other", onGit("/repo")),
      ],
      { Plan: false, Kid: false, Other: true },
    ],
    [
      "a team with an active Builder and an active unrelated session",
      [
        row("p", "Plan", onGit("/repo"), { role: "planner" }),
        row("k", "Kid", onGit("/repo"), { ...active(), role: "builder", parentSessionId: sid("p") }),
        row("o", "Other", onGit("/repo"), active()),
      ],
      { Plan: true, Kid: true, Other: true },
    ],
    [
      "two active peers in linked worktrees of one repository",
      [
        row("a", "Alpha", onGit("/repo"), active()),
        row("b", "Beta", onGit("/repo/.sgy/worktrees/w", "sgy/w"), active()),
      ],
      { Alpha: false, Beta: false },
    ],
    [
      "two active peers in one folder outside Git",
      [
        row("a", "Alpha", { kind: "folder", cwd: "/notes" }, active()),
        row("b", "Beta", { kind: "folder", cwd: "/notes" }, active()),
      ],
      { Alpha: true, Beta: true },
    ],
    [
      "active peers with unavailable or unknown checkouts",
      [
        row("a", "Alpha", { kind: "unavailable", cwd: "/gone", reason: "missing" }, active()),
        row("b", "Beta", { kind: "unavailable", cwd: "/gone", reason: "missing" }, active()),
        row("c", "Gamma", undefined, active()),
      ],
      { Alpha: false, Beta: false, Gamma: false },
    ],
  ])("%s", async (_row, badges, shared) => {
    const { props } = switcherProps({ badges, activeSessionId: null, columns: 100, rows: 30 });
    const sw = await mountSwitcher(props);
    for (const [title, isShared] of Object.entries(shared)) {
      expect(lineOf(sw.frame(), title).includes("shared"), title).toBe(isShared);
    }
  });

  it("shows the branch, says which folder is shared with how many active others, and drops the branch, then the word, when narrow", async () => {
    const badges = [
      row("a", "Alpha work", onGit("/repo", "main"), active()),
      row("b", "Beta work", onGit("/repo", "main"), active()),
      row("c", "Gamma", onGit("/repo", null), active()),
      row("d", "Delta", onGit("/elsewhere", "dev", "/elsewhere/.git"), active()),
    ];
    const { props } = switcherProps({ badges, activeSessionId: null, columns: 100, rows: 30 });
    const sw = await mountSwitcher(props);
    expect(lineOf(sw.frame(), "Alpha work")).toMatch(/Alpha work.*main.*⚠ shared/);
    expect(lineOf(sw.frame(), "Gamma")).toContain("abc1234");
    expect(lineOf(sw.frame(), "Delta")).toContain("dev");
    await sw.press(DOWN);
    expect(sw.frame()).toMatch(/Shares repo with 2 other active sessions/);
    await sw.press(DOWN, DOWN, DOWN);
    expect(sw.frame()).not.toMatch(/Shares /);

    await sw.rerender({ ...props, columns: 26 });
    const narrow = lineOf(sw.frame(), "Alpha");
    expect(narrow).toContain("⚠");
    expect(narrow).not.toContain("main");
    expect(narrow).not.toContain("shared");
  });

  it("describes 1 other active session for an idle row sharing with a lone active peer and does not warn on the active row", async () => {
    const badges = [
      row("a", "Active one", onGit("/repo", "main"), active()),
      row("b", "Idle one", onGit("/repo", "main")),
    ];
    const { props } = switcherProps({ badges, activeSessionId: null, columns: 100, rows: 30 });
    const sw = await mountSwitcher(props);
    expect(sw.frame()).not.toMatch(/Shares /);
    await sw.press(DOWN);
    expect(sw.frame()).toContain("Shares repo with 1 other active session");
  });

  it("drops a wide branch before it crowds out the shared warning", async () => {
    const checkout = onGit("/repo", "改".repeat(15));
    const badges = [row("a", "Alpha", checkout, active()), row("b", "Beta", checkout, active())];
    const { props } = switcherProps({ badges, activeSessionId: null, columns: 40, rows: 20 });
    const sw = await mountSwitcher(props);
    const line = lineOf(sw.frame(), "Alpha");
    expect(line).toContain("⚠ shared");
    expect(line).not.toContain("改");
  });

  it("keeps the tag, the selected row and the footer inside 9 to 30 rows", async () => {
    const badges = Array.from({ length: 8 }, (_, i) => row(`s-${i}`, `Agent ${i}`, onGit("/repo"), active()));
    let prevHeader = false;
    for (let rows = 9; rows <= 30; rows += 1) {
      const { props } = switcherProps({ badges, activeSessionId: null, columns: 100, rows });
      const sw = await mountSwitcher(props);
      await sw.press(DOWN, DOWN);
      const frame = sw.frame();
      expect(frame.split("\n").length, `rows=${rows}`).toBeLessThanOrEqual(rows);
      expect(frame, `rows=${rows}`).toContain("↑/↓ navigate");
      expect(lineOf(frame, "› Agent 2"), `rows=${rows}`).toContain("shared");
      const header = frame.includes("Supergravity · Agents");
      if (frame.includes("Shares repo")) expect(header).toBe(true);
      if (prevHeader) expect(header, `rows=${rows}`).toBe(true);
      prevHeader = header;
      sw.instance.unmount();
    }
  });

  it("marks a restored row from the same lookups when a peer is active and refreshes them when Agents opens", async () => {
    const read = vi.fn(
      async (cwd: string): Promise<CheckoutInfo> => onGit(cwd === "/elsewhere" ? "/elsewhere" : "/work/repo"),
    );
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout: read });
    const { server, client } = createConnectedClient({ onSessionPrompt: () => {} }, { store });
    await client.start();
    const id = await client.createSession(absPath("/work/repo"));
    store.setActiveSession(id);
    store.setSessionLocalTitle(id, "Live one");
    const promptPromise = client.sendPrompt(id, "work").catch(() => {});
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <SessionsOverlay
          store={store}
          client={client}
          workspaceRoot={wsRoot("/work/repo")}
          launchFolder={absPath("/launch")}
          activeSessionId={id}
          mascotState="idle"
          columns={110}
          rows={30}
          persistedSessions={[
            { sessionId: sid("saved-1"), cwd: absPath("/work/repo"), title: "Saved one" },
            { sessionId: sid("saved-2"), cwd: absPath("/elsewhere"), title: "Far one" },
          ]}
          onClose={vi.fn()}
          onError={vi.fn()}
        />,
      );
    });
    await vi.waitFor(() => expect(lineOf(instance.lastFrame() ?? "", "Saved one")).toContain("shared"));
    expect(lineOf(instance.lastFrame() ?? "", "Live one")).not.toContain("shared");
    expect(lineOf(instance.lastFrame() ?? "", "Far one")).not.toContain("shared");
    expect(read.mock.calls.map(([cwd]) => cwd).sort()).toEqual(["/elsewhere", "/launch", "/work/repo"]);
    await act(async () => instance.unmount());
    await client.stop();
    await promptPromise;
    expect(server.invariantErrors).toEqual([]);
  });

  it("suppresses warnings while preserving branch refs when computeCheckoutSharing receives { warn: false }", async () => {
    const { computeCheckoutSharing, mergeOpenSessionBadges } = await import("../../src/ui/checkout-sharing.js");
    const checkouts = new Map<string, CheckoutInfo>([
      ["/work/repo/a", onGit("/work/repo", "main")],
      ["/work/repo/b", onGit("/work/repo", null)],
      ["/elsewhere", onGit("/elsewhere", "dev", "/elsewhere/.git")],
    ]);
    const live = [row("live-1", "Live", checkouts.get("/work/repo/a"), active())];
    const persisted = [
      { sessionId: sid("live-1"), cwd: absPath("/work/repo/a"), title: "Live" },
      { sessionId: sid("saved-1"), cwd: absPath("/work/repo/b"), title: "Saved teammate" },
      { sessionId: sid("saved-2"), cwd: absPath("/elsewhere"), title: "Other worktree" },
    ];
    const merged = mergeOpenSessionBadges(live, persisted, {}, (cwd) => checkouts.get(cwd));
    const activeSharing = computeCheckoutSharing(merged, {});
    expect(activeSharing.describe("live-1")).toBeNull();
    expect(activeSharing.describe("saved-1")).toBe("Shares repo with 1 other active session");
    expect(activeSharing.describe("saved-2")).toBeNull();

    const suppressed = computeCheckoutSharing(merged, {}, { warn: false });
    expect(suppressed.marks.get("live-1")).toEqual({ shared: false, ref: "main" });
    expect(suppressed.marks.get("saved-1")).toEqual({ shared: false, ref: "abc1234" });
    expect(suppressed.marks.get("saved-2")).toEqual({ shared: false, ref: "dev" });
    expect(suppressed.describe("live-1")).toBeNull();
    expect(suppressed.describe("saved-1")).toBeNull();
    expect(suppressed.describe("saved-2")).toBeNull();
  });

  it("hides row tags and header warning when sharedCheckoutWarning is false while keeping branch refs", async () => {
    const badges = [
      row("a", "Alpha work", onGit("/repo", "main"), active()),
      row("b", "Beta work", onGit("/repo", "main"), active()),
    ];
    const { props } = switcherProps({
      badges,
      activeSessionId: null,
      sharedCheckoutWarning: false,
      columns: 100,
      rows: 30,
    });
    const sw = await mountSwitcher(props);
    const frame = sw.frame();
    expect(lineOf(frame, "Alpha work")).toContain("main");
    expect(lineOf(frame, "Beta work")).toContain("main");
    expect(frame).not.toContain("⚠");
    expect(frame).not.toContain("shared");
    expect(frame).not.toContain("Shares ");

    await sw.rerender({ ...props, columns: 26 });
    expect(sw.frame()).not.toContain("⚠");
  });
});
