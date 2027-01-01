import assert from "node:assert/strict";
import fc from "fast-check";
import { absPath, builderSid, plannerSid, sid, tid, wsRoot } from "../helpers/ids.js";
import { longCommands, modelRunOptions } from "../helpers/model-runs.js";
import type { SessionId } from "../../src/domain/ids.js";
import chalk from "chalk";
import { cleanup, render } from "ink-testing-library";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import React from "react";
import { act } from "react";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import { resolveModelSpec } from "../../src/domain/models.js";
import { QuotaManager, type QuotaBucket, type QuotaErrorKind, type QuotaViewState } from "../../src/acp/quota.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import {
  createLocalConfigStore,
  DEFAULT_ORCHESTRATOR_CONFIG,
  type LocalConfigPatch,
} from "../../src/store/local-config.js";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import {
  type BackgroundTaskSummary,
  type SessionState,
  type TaskStep,
  type ToolCallRecord,
  type TranscriptEntry,
} from "../../src/types/acp.js";
import { ActivityDock, activityDockRows } from "../../src/ui/ActivityDock.js";
import { formatBackgroundTaskNotice } from "../../src/ui/app/use-background-task-notices.js";
import { buildOrchestratorFooterStatus } from "../../src/ui/orchestrator-display.js";
import { SubagentStrip, formatRemainingTtl } from "../../src/ui/SubagentStrip.js";
import { newSessionDefaultsFromConfig } from "../../src/ui/new-session.js";
import { App } from "../../src/ui/App.js";
import { PromptInput } from "../../src/ui/PromptInput.js";
import { useLocalConfig } from "../../src/ui/app/use-local-config.js";
import { useSessionActions } from "../../src/ui/app/use-session-actions.js";
import { useSessionController } from "../../src/ui/app/use-session-controller.js";
import {
  useActiveSessionActivity,
  useActiveSessionChrome,
  useActiveSessionTranscript,
  useActiveSessionTurnStatus,
  useActiveSessionUsage,
  useActiveSessionUserPrompts,
  useOrchestratorFooterStatus,
  useSessionCheckout,
  useSessionLocalMeta,
  useStoreAgentMeta,
  type ActiveSessionActivity,
  type ActiveSessionChrome,
  type ActiveSessionTranscript,
  type ActiveSessionTurnStatus,
  type ActiveSessionUsage,
  type ActiveSessionUserPrompts,
  type SessionLocalMetaSlice,
  type StoreAgentMeta,
} from "../../src/ui/app/use-store-snapshots.js";
import { truncateCells, wrapCells } from "../../src/ui/text-layout.js";
import { supportsTruecolor } from "../../src/ui/terminal.js";
import { buildOccupancyGrid, type GridCell, ContextPanel } from "../../src/ui/ContextPanel.js";
import {
  computeFullHeaderRows,
  formatWorkspaceFolderName,
  Header,
  HEADER_COMPACT_ROWS,
  MIN_CHAT_ROWS,
} from "../../src/ui/Header.js";
import { refLabel } from "../../src/ui/checkout-sharing.js";
import { getModelBigArtLines, resolveModelArtKey, type ModelArtKey } from "../../src/mascot/model-art.generated.js";
import { ModelArt, resolveModelTileSpec } from "../../src/mascot/ModelArt.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { ThemeProvider, resolveColorMode } from "../../src/ui/theme.js";
import { formatModeDisplay, formatStatusLineContext, Footer, planFooter } from "../../src/ui/Footer.js";
import { Welcome } from "../../src/ui/Welcome.js";
import { Box } from "ink";
import { TaskChecklist } from "../../src/ui/TaskChecklist.js";
import {
  FOOTER_ROWS,
  MIN_MODAL_DETAIL_ROWS,
  MIN_PERMISSION_DETAIL_ROWS,
  permissionModalRows,
  promptRestRows,
  computeLayoutBudget,
  useLayoutBudget,
} from "../../src/ui/app/use-layout-budget.js";
import { QUOTA_STALE_MS, formatQuotaBar, formatQuotaError, formatStatusLineQuota } from "../../src/ui/quota-format.js";
import { contextLevel, contextLevelColor, usageColor } from "../../src/ui/usage-color.js";
import {
  adjustScrollWindow,
  formatSingleLineDescription,
  resolvePickerChromeLayout,
} from "../../src/ui/slash-menu-layout.js";
import { assistantEntry } from "../helpers/entries.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { pressEsc, renderTty, waitForFrame, type RenderedTty } from "../helpers/ui.js";
import { render as inkRender, renderToString, Text } from "ink";
import { PassThrough } from "node:stream";
import { resolveAutoCompactWindow } from "../../src/store/auto-compact.js";
import { formatAutoCompactLine, formatModelWindow, formatTokenCount } from "../../src/ui/token-format.js";
import { KeyHints, fitKeyHints, type KeyHint } from "../../src/ui/KeyHints.js";
import { KEYS } from "../../src/ui/shortcuts.js";
import { type AcpClientLike, type AppProps } from "../../src/ui/App.js";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import { defaultSessionNewPayload } from "../helpers/fake-agy.js";
import { flushMicrotasks } from "../helpers/ui.js";
import { withPlatform } from "../helpers/env.js";
import { useAttention } from "../../src/ui/app/use-attention.js";
import type { BuilderRecord } from "../../src/acp/orchestrator.js";
import { getBuilderWarmRemainingSeconds as computeBuilderWarmRemainingSeconds } from "../../src/acp/orchestrator-reaper.js";
import {
  ALL_INTERACTION_OWNERS,
  canPromptHandleInput,
  canTranscriptSearchHandleKey,
  createInitialInteractionState,
  deriveInteractionCapabilities,
  deriveInteractionOwner,
  type EffectStamp,
  type EffectValidationTarget,
  type InteractionEvent,
  type InteractionFacts,
  type InteractionOwner,
  type InteractionState,
  isChordAllowedForOwner,
  isChordArmedForFacts,
  isEffectStampCurrent,
  isStandaloneShellTrigger,
  transitionInteraction,
} from "../../src/ui/app/interaction-state.js";
import type { Overlay } from "../../src/ui/app/overlay.js";

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    cleanup();
  });
});

function makeLongEntries(count: number): TranscriptEntry[] {
  return Array.from({ length: count }, (_, idx) => {
    const i = idx + 1;
    const text = `Message line ${i}\nSecond line of message ${i}`;
    return i % 2 === 1
      ? { id: `e-${i}`, role: "user" as const, text, toolCalls: [], blocks: [] }
      : assistantEntry({ id: `e-${i}`, text });
  });
}

const sub = (id: string, role: string, status: ToolCallRecord["status"]): ToolCallRecord => ({
  toolCallId: id,
  name: "invoke_subagent",
  title: "Run invoke_subagent",
  status,
  locations: [],
  subagent: { role },
});

const turn = (calls: ToolCallRecord[]) =>
  assistantEntry({
    toolCalls: calls,
    blocks: calls.map((c) => ({ kind: "tool_call" as const, toolCallId: c.toolCallId })),
  });

const stepsOf = (count: number, active: number, title = (i: number) => `s${i + 1}`): TaskStep[] =>
  Array.from({ length: count }, (_, i) => ({
    title: title(i),
    status: i < active ? "done" : i === active ? "in_progress" : "pending",
  }));

const eight = stepsOf(8, 6);
const steps8 = stepsOf(8, 3);

function dockSession(over: Partial<SessionState> = {}): SessionState {
  return { ...createSessionState(sid("s-1"), absPath("/workspace/app")), status: "working", ...over };
}

async function frameOf(node: React.JSX.Element): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(node);
  });
  return inst.lastFrame() ?? "";
}

const plainFrame = (node: React.JSX.Element): string => stripAnsi(render(node).lastFrame() ?? "");

const perm = (sessionId: string, toolCallId: string, extra: Record<string, unknown> = {}) =>
  ({
    sessionId,
    toolCallId,
    title: "Allow it?",
    options: [
      { optionId: "a", name: "Allow once", kind: "allow_once" },
      { optionId: "r", name: "Reject", kind: "reject_once" },
    ],
    ...extra,
  }) as NonNullable<SessionState["pendingPermission"]>;

interface AppHarness extends RenderedTty {
  store: SessionStore;
  sessionId: string;
  send(keys: string, waitMs?: number): Promise<void>;
}

function useAppHarness() {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });
  return async function mount(opts: {
    columns: number;
    rows: number;
    config?: LocalConfigPatch;
    session?: Partial<SessionState>;
    store?: SessionStore;
    quota?: QuotaViewState;
  }): Promise<AppHarness> {
    const { server, store, client } = createConnectedClient({}, { store: opts.store });
    await client.start();
    const sessionId = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(sessionId);
    if (opts.session) store.upsertSession({ ...store.getSession(sessionId)!, ...opts.session });
    let dir: string | undefined;
    let localConfigStore: ReturnType<typeof createLocalConfigStore> | undefined;
    if (opts.config) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-layout-"));
      localConfigStore = createLocalConfigStore(path.join(dir, "config.json"));
      localConfigStore.update(opts.config);
    }
    const quotaManager =
      opts.quota && localConfigStore
        ? new QuotaManager({
            configStore: localConfigStore,
            probe: () => ({ promise: Promise.resolve({ ok: true, snapshot: opts.quota!.snapshot! }), abort: vi.fn() }),
          })
        : undefined;
    await quotaManager?.refresh();
    const tty = await renderTty(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: wsRoot("/workspace/app"),
        ...(quotaManager ? { quotaManager } : {}),
        ...(localConfigStore ? { localConfigStore } : {}),
      }),
      { columns: opts.columns, rows: opts.rows },
    );
    cleanups.push(async () => {
      await tty.unmount();
      quotaManager?.dispose();
      await client.stop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      expect(server.invariantErrors).toEqual([]);
    });
    const send = async (keys: string) => {
      await act(async () => {
        tty.stdin.write(keys);
      });
      await flushMicrotasks();
    };
    return { ...tty, store, sessionId, send };
  };
}

const linesOf = (frame: string): string[] => frame.replace(/\n$/, "").split("\n");

function expectFits(frame: string, columns: number, rows: number): string[] {
  const lines = linesOf(frame);
  expect(lines.length).toBeLessThanOrEqual(rows);
  for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(columns);
  return lines;
}

function expectChrome(frame: string, columns: number, rows: number): string[] {
  const lines = expectFits(frame, columns, rows);
  expect(lines.filter((line) => line.includes("Ctx:"))).toHaveLength(1);
  expect(lines.at(-1)).toContain("Ctx:");
  expect(lines.at(-2)).toMatch(/^╰─+╯$/);
  const top = lines.findLastIndex((line, i) => i < lines.length - 2 && /^╭.*╮$/.test(line));
  const body = lines.slice(top + 1, -2);
  expect(body.length).toBeGreaterThanOrEqual(1);
  expect(body[0]).toMatch(/^│ *> /);
  for (const line of body) expect(line).toMatch(/^│.*│$/);
  return lines;
}

interface LayoutRow {
  columns: number;
  rows: number;
  config?: LocalConfigPatch;
  session?: (sessionId: string) => Partial<SessionState>;
  setup?: (store: SessionStore, sessionId: string) => void;
  keys?: string[];
  waitFor: string;
  check?: (lines: string[], frame: string, h: AppHarness) => void | Promise<void>;
}

const LONG_TITLE =
  "Approve running a very long diagnostic shell command that wraps across multiple rows in narrow terminals";
const UNPINNED: LocalConfigPatch = { stickyHeader: false };
const overlay = (command: string, title: string): LayoutRow => ({
  columns: 100,
  rows: 12,
  keys: [command, "\r"],
  waitFor: title,
});
const blockedOnPermission = (extra: Record<string, unknown>) => (sessionId: string) => ({
  status: "waiting_approval" as const,
  taskSteps: steps8,
  activeTurn: turn([sub("a", "A", "in_progress"), sub("b", "B", "in_progress")]),
  pendingPermission: perm(sessionId, "p", extra),
});

const LAYOUT_MATRIX: Array<[string, LayoutRow]> = [
  [
    "80x24 compact approval",
    {
      columns: 80,
      rows: 24,
      config: { chrome: "compact" },
      session: (id) => ({ ...blockedOnPermission({})(id), title: "Review session" }),
      waitFor: "Allow once",
      check: (lines, frame) => {
        expect(lines[0]).toContain("Review session");
        expect(lines.at(-2)).toMatch(/^ *> /);
        expect(lines.at(-1)).toContain("default");
        expect(frame).toContain("Reject");
      },
    },
  ],
  ["100x12 /model", overlay("/model", "Select model")],
  ["100x12 /effort", overlay("/effort", "Effort — Gemini 4 Neon")],
  ["100x12 /color", overlay("/color", "Select session color")],
  ["100x12 /mode", overlay("/mode", "Select mode")],
  ["100x12 /context", overlay("/context", "Context usage")],
  ["100x12 /config", overlay("/config", "Status  Config  Usage  Stats")],
  ["100x12 /usage", overlay("/usage", "Account quota")],
  [
    "80x24 long chat: status line and prompt placeholder",
    {
      columns: 80,
      rows: 24,
      session: () => ({ entries: makeLongEntries(30) }),
      waitFor: "Message line 30",
      check: (lines) => {
        const status = lines.at(-1)!;
        expect(status).toContain("? for shortcuts");
        expect(status).toContain("▸ default");
        for (const gone of ["Turn:", "← sessions", "default permissions"]) {
          expect(status).not.toContain(gone);
        }
        expect(lines.at(-3)).toContain("/commands · @ files · $ skills");
      },
    },
  ],
  [
    "100x40 headerSize small: compact header on a tall terminal",
    {
      columns: 100,
      rows: 40,
      config: { headerSize: "small" },
      session: () => ({ entries: makeLongEntries(4) }),
      waitFor: "Message line 4",
      check: (lines) => {
        expect(lines[0]).toMatch(/^╭/);
        expect(lines[HEADER_COMPACT_ROWS - 1]).toMatch(/^╰/);
        expect(lines.slice(0, HEADER_COMPACT_ROWS).join("\n")).toContain("Gemini 4 Neon");
      },
    },
  ],
  [
    "80x24 checklist dock: pinned above the prompt, update_steps pill hidden",
    {
      columns: 80,
      rows: 24,
      session: () => ({
        status: "working",
        entries: makeLongEntries(10),
        activeTurn: assistantEntry({
          toolCalls: [
            {
              toolCallId: "u1",
              name: "update_steps",
              title: "Run update_steps",
              status: "in_progress",
              locations: [],
              rawInput: { steps: [{ title: "alpha", status: "done" }] },
            },
          ],
          blocks: [{ kind: "tool_call", toolCallId: "u1" }],
        }),
        taskSteps: [
          { title: "alpha", status: "done" },
          { title: "beta", status: "in_progress" },
          { title: "gamma", status: "pending" },
        ],
      }),
      waitFor: "1/3 steps · Working",
      check: (lines, frame) => {
        expect(frame).toContain("⠋ beta");
        expect(frame).not.toContain("Run update_steps");
      },
    },
  ],
  [
    "50x16 25 steps: the dock stays within its budget and the active step shows",
    {
      columns: 50,
      rows: 16,
      config: UNPINNED,
      session: () => ({
        entries: makeLongEntries(2),
        taskSteps: stepsOf(25, 10, (i) => `Step ${i + 1}: very long task description that wraps`),
      }),
      waitFor: "10/25 steps",
      check: (lines, frame) => expect(frame).toContain("Step 11"),
    },
  ],
  [
    "50x16 permission: long title untruncated",
    {
      columns: 50,
      rows: 16,
      session: (id) => ({
        status: "waiting_approval",
        entries: makeLongEntries(4),
        pendingPermission: perm(id, "p-long", { title: LONG_TITLE }),
      }),
      waitFor: "Allow once",
      check: (lines, frame) => {
        expect(frame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ")).toContain(LONG_TITLE);
        expect(frame).toContain("/commands · @ files · $ skills");
      },
    },
  ],
  [
    "100x12 short permission: full modal and a one-line dock",
    {
      columns: 100,
      rows: 12,
      config: UNPINNED,
      session: blockedOnPermission({}),
      waitFor: "Allow once",
      check: (lines, frame) => {
        for (const text of ["Allow it?", "Reject", "Tasks 3/8 · 2 subagents"]) {
          expect(frame).toContain(text);
        }
        expect(frame).not.toContain("◇ A");
      },
    },
  ],
  [
    "100x12 long permission: the dock gives way to the modal",
    {
      columns: 100,
      rows: 12,
      config: UNPINNED,
      session: blockedOnPermission({
        name: "run_command",
        rawInput: { CommandLine: Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n") },
      }),
      waitFor: "Allow once",
      check: async (lines, frame, h) => {
        expect(frame).toContain("Reject");
        expect(frame).toContain("echo 0");
        expect(frame).not.toContain("3/8");
        let shown = frame;
        let seen = frame;
        for (let i = 0; i < 40 && !seen.includes("echo 29"); i += 1) {
          const before = shown;
          await h.send("\u001b[6~", 0);
          shown = await waitForFrame(h.getLastFrame, (f) => f !== before);
          expectChrome(shown, 100, 12);
          for (const text of ["Allow once", "Reject"]) expect(shown).toContain(text);
          seen += shown;
        }
        expect(seen).toContain("echo 29");
      },
    },
  ],
  ...(
    [
      [100, 3],
      [100, 4],
      [80, 3],
      [80, 4],
    ] as const
  ).map(([columns, optionCount]): [string, LayoutRow] => [
    `${columns}x12 long permission with ${optionCount} options: prompt and footer stay, PgDn reaches the end`,
    {
      columns,
      rows: 12,
      config: UNPINNED,
      session: blockedOnPermission({
        name: "run_command",
        rawInput: { CommandLine: Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n") },
        options: Array.from({ length: optionCount }, (_, i) => ({
          optionId: `o${i}`,
          name: `Choice ${i}`,
          kind: "allow_once",
        })),
      }),
      waitFor: "Choice 0",
      check: async (lines, frame, h) => {
        expectChrome(frame, columns, 12);
        expect(frame).toContain("echo 0");
        expect(frame).toContain(`Choice ${optionCount - 1}`);
        let shown = frame;
        let seen = frame;
        for (let i = 0; i < 40 && !seen.includes("echo 29"); i += 1) {
          const before = shown;
          await h.send("\u001b[6~", 0);
          shown = await waitForFrame(h.getLastFrame, (f) => f !== before);
          expectChrome(shown, columns, 12);
          expect(shown).toContain(`Choice ${optionCount - 1}`);
          seen += shown;
        }
        expect(seen).toContain("echo 29");
      },
    },
  ]),
  [
    "80x16 queued permission: the queue label in the title is counted",
    {
      columns: 80,
      rows: 16,
      config: UNPINNED,
      session: blockedOnPermission({
        title: "x".repeat(70),
        queueLength: 3,
        queuePosition: 1,
        name: "run_command",
        rawInput: { CommandLine: Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n") },
      }),
      waitFor: "Allow once",
      check: (lines, frame) => {
        expectChrome(frame, 80, 16);
        expect(frame).toContain("Reject");
      },
    },
  ],
  [
    "30x20 Ctrl+C notice: footer stays one row with the notice and Ctx",
    { columns: 30, rows: 20, keys: ["\u0003"], waitFor: "Press Ctrl+C" },
  ],
  [
    "100x31 sticky header: pinned while PgUp/PgDn scroll a long chat",
    {
      columns: 100,
      rows: 31,
      setup: (store, id) => {
        store.setSessionLocalTitle(sid(id), "Long chat");
        for (let i = 1; i <= 20; i += 1) {
          store.beginTurn(sid(id), `Message ${i}`);
          store.applySessionUpdate(sid(id), {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `Reply ${i}\nsecond line` },
          });
          store.completeTurn(sid(id), "end_turn");
        }
      },
      waitFor: "Reply 20",
      check: async (lines, frame, h) => {
        const headerTop = lines[0];
        expect(lines.slice(0, 6).join("\n")).toContain("Supergravity");
        expect(frame).not.toMatch(/Message 1\b/);
        for (let i = 0; i < 10; i += 1) await h.send("\u001b[5~");
        const up = expectChrome(await waitForFrame(h.getLastFrame, (f) => /Message 1\b/.test(f)), 100, 31);
        expect(up[0]).toBe(headerTop);
        expect(up.slice(0, 6).join("\n")).toContain("Supergravity");
        for (let i = 0; i < 10; i += 1) await h.send("\u001b[6~");
        const down = expectChrome(await waitForFrame(h.getLastFrame, (f) => f.includes("Reply 20")), 100, 31);
        expect(down[0]).toBe(headerTop);
        expect(down.join("\n")).toContain("Reply 20");
      },
    },
  ],
];

describe("layout matrix (real <App /> over the fake agy)", () => {
  const mount = useAppHarness();

  it.each([true, false])(
    "keeps both quota windows at 54x14 and restores reset times with hints %s",
    async (showHints) => {
      const h = await mount({
        columns: 54,
        rows: 14,
        config: { showHints, quotaEnabled: true },
        quota: makeState({}, Date.now()),
        session: { contextUsage: showHints ? { used: 42000, size: 1048576 } : null },
      });
      const frame = h.getLastFrame;
      await waitForFrame(frame, (f) => f.includes("Ctx:"));
      const footer = expectFits(frame(), 54, 14).at(-1)!;
      await h.send("/usage");
      await h.send("\r");
      await waitForFrame(frame, (f) => f.includes("Gemini Models"));
      expect(expectFits(frame(), 54, 14).find((row) => row.includes("Gemini Models"))).toMatch(/5h.*2%.*Weekly.*1%/);
      expect(footer).toMatch(/5h.*2%.*(?:Weekly|7d).*1%.*Ctx:/);
      await h.resize(120, 36);
      await waitForFrame(frame, (f) => f.includes("resets in"));
      expect(expectFits(frame(), 120, 36).at(-1)!.includes("shortcuts")).toBe(showHints);
    },
  );

  it.each(LAYOUT_MATRIX)("%s", async (_name, row) => {
    const h = await mount({
      columns: row.columns,
      rows: row.rows,
      ...(row.config ? { config: row.config } : {}),
    });
    if (row.session) {
      const patch = row.session(h.sessionId);
      await act(async () => {
        h.store.upsertSession({ ...h.store.getSession(sid(h.sessionId))!, ...patch });
      });
    }
    if (row.setup) {
      await act(async () => {
        row.setup!(h.store, h.sessionId);
      });
    }
    for (const keys of row.keys ?? []) await h.send(keys);
    const frame = await waitForFrame(h.getLastFrame, (f) => f.includes(row.waitFor));
    const lines =
      row.config?.chrome === "compact"
        ? expectFits(frame, row.columns, row.rows)
        : expectChrome(frame, row.columns, row.rows);
    await row.check?.(lines, frame, h);
  });

  it("only labels the active checkout when an earlier read finishes late", async () => {
    const first = Promise.withResolvers<void>();
    const readCheckout = vi.fn(async (cwd: string) => {
      if (cwd === "/workspace/app") await first.promise;
      return {
        kind: "git" as const,
        cwd,
        toplevel: cwd,
        commonDir: cwd,
        head: null,
        branch: cwd === "/workspace/app" ? "late-branch" : "current-branch",
      };
    });
    const store = new SessionStore({ readCheckout, badgeThrottleMs: 0 });
    const h = await mount({ columns: 80, rows: 24, store });
    expect(readCheckout).toHaveBeenCalledWith("/workspace/app");
    await act(async () => {
      store.upsertSession(createSessionState(sid("second"), absPath("/workspace/other")));
      store.setActiveSession(sid("second"));
    });
    await waitForFrame(h.getLastFrame, (f) => f.includes("current-branch"));
    await act(async () => first.resolve());
    await vi.waitFor(() => expect(store.getCheckout("/workspace/app")).toBeDefined());
    expect(h.getLastFrame()).not.toContain("late-branch");
    expect(readCheckout).toHaveBeenCalledTimes(2);
  });

  it("renders in color even when the developer's shell disables it", () => {
    expect(resolveColorMode()).not.toBe("none");
  });

  it("NO_COLOR removes every color escape from the App's output", async () => {
    const colorSgr = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
      // Rendered frames are stripped by renderTty, so read the raw stream instead.
      const capture = async (): Promise<string> => {
        let written = "";
        const { PassThrough } = await import("node:stream");
        const { render: inkRender } = await import("ink");
        const { server, store, client } = createConnectedClient();
        await client.start();
        const sessionId = await client.createSession(absPath("/workspace/app"));
        store.setActiveSession(sessionId);
        store.upsertSession({ ...store.getSession(sessionId)!, entries: makeLongEntries(4) });
        const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 24 });
        stdout.on("data", (c: Buffer) => {
          written += c.toString();
        });
        const stdin = Object.assign(new PassThrough(), {
          isTTY: true,
          setRawMode: () => stdin,
          ref: () => stdin,
          unref: () => stdin,
        });
        let inst!: ReturnType<typeof inkRender>;
        await act(async () => {
          inst = inkRender(React.createElement(App, { store, client, workspaceRoot: wsRoot("/workspace/app") }), {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            patchConsole: false,
            exitOnCtrlC: false,
          });
        });
        await vi.waitFor(() => expect(stripVTControlCharacters(written)).toContain("Message line 4"));
        await act(async () => {
          inst.unmount();
        });
        await client.stop();
        expect(server.invariantErrors).toEqual([]);
        return written;
      };
      vi.stubEnv("NO_COLOR", undefined);
      expect(await capture()).toMatch(colorSgr);
      vi.stubEnv("NO_COLOR", "1");
      const noColor = await capture();
      expect(stripVTControlCharacters(noColor)).toContain("Supergravity");
      expect(noColor).not.toMatch(colorSgr);
    } finally {
      vi.unstubAllEnvs();
      chalk.level = prevLevel;
    }
  });
});

describe("background attention (real <App />)", () => {
  const alert = (text: string) => `\x07\x1b]9;Supergravity: ${text}\x07`;
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function mountAttention({ notifications = true, isTTY = true } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-bell-"));
    const localConfigStore = createLocalConfigStore(path.join(dir, "config.json"));
    localConfigStore.update({ notifications });
    const { server, store, client } = createConnectedClient();
    await client.start();
    const ids: Record<string, SessionId> = {};
    for (const name of ["Front", "Alpha", "Beta", "Gamma", "Delta"]) {
      ids[name] = await client.createSession(absPath("/workspace/app"));
      store.setSessionLocalTitle(ids[name]!, name);
    }
    store.setActiveSession(ids.Front!);
    const writes: string[] = [];
    const origTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as never);
    const tty = await renderTty(
      React.createElement(App, { store, client, workspaceRoot: wsRoot("/workspace/app"), localConfigStore }),
      { columns: 100, rows: 30 },
    );
    cleanups.push(async () => {
      await tty.unmount();
      await client.stop();
      Object.defineProperty(process.stdout, "isTTY", { value: origTTY, configurable: true });
      fs.rmSync(dir, { recursive: true, force: true });
      expect(server.invariantErrors).toEqual([]);
    });
    const alerts = () => writes.filter((s) => s.includes("\x1b]9;"));
    const at = async (time: number, change: () => void) => {
      vi.setSystemTime(time);
      await act(async () => {
        change();
      });
      await flushMicrotasks();
    };
    return { store, ids, alerts, tty, at };
  }

  it("rings once per background session needing the user, throttled to 5 s, never for the foreground", async () => {
    const { store, ids, alerts, tty, at } = await mountAttention();
    const T0 = new Date(2026, 5, 1, 12).getTime();

    await at(T0 - 60_000, () => store.setSessionError(ids.Alpha!, "boom"));
    await waitForFrame(tty.getLastFrame, (f) => f.includes("◈ 1 needs input"));
    expect(alerts()).toEqual([]);

    await at(T0, () => store.setPendingPermission(ids.Front!, perm(ids.Front!, "f1")));
    await at(T0, () => store.setPendingPermission(ids.Beta!, perm(ids.Beta!, "b1")));
    await vi.waitFor(() => expect(alerts()).toHaveLength(1));
    expect(alerts()).toEqual([alert("Beta needs approval")]);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("◆ 1 needs approval"));

    await at(T0 + 4_999, () => store.setPendingPermission(ids.Gamma!, perm(ids.Gamma!, "g1")));
    await at(T0 + 5_000, () => store.upsertSession({ ...store.getSession(ids.Delta!)!, status: "waiting_input" }));
    await vi.waitFor(() => expect(alerts().length).toBeGreaterThanOrEqual(2));
    expect(alerts()).toEqual([alert("Beta needs approval"), alert("Delta needs input")]);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("◆ 2 needs approval"));
  });

  it.each<[string, (store: SessionStore, id: string) => void, string]>([
    [
      "a local title with BEL, an OSC 52 write and C1 controls keeps only its text",
      (store, id) => store.setSessionLocalTitle(sid(id), "Build\u0007\u001b]52;c;aGVsbG8=\u0007\u009b31m\u0085Job"),
      "BuildJob",
    ],
    [
      "a local title of controls only falls back to agy's title, stripped as well",
      (store, id) => {
        store.setSessionLocalTitle(sid(id), "\u001b[31m\u0007");
        store.upsertSession({ ...store.getSession(sid(id))!, title: "Srv\u001b]0;x\u0007Name\u0090dcs\u009c" });
      },
      "SrvName",
    ],
    [
      "titles with nothing printable fall back to a generic label",
      (store, id) => {
        store.setSessionLocalTitle(sid(id), "\u009b2J\u0085");
        store.upsertSession({ ...store.getSession(sid(id))!, title: "\u001bP1$r\u001b\\" });
      },
      "Background session",
    ],
  ])("OSC 9 alert: %s", async (_name, setTitles, label) => {
    const { store, ids, alerts } = await mountAttention();
    await act(async () => {
      setTitles(store, ids.Beta!);
      store.setPendingPermission(ids.Beta!, perm(ids.Beta!, "b1"));
    });
    await vi.waitFor(() => expect(alerts()).toHaveLength(1));
    expect(alerts()).toEqual([alert(`${label} needs approval`)]);
    expect(alerts()[0]!.slice("\x07\x1b]9;".length, -1)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it.each([
    ["notifications are off", { notifications: false }],
    ["stdout is not a TTY", { isTTY: false }],
  ])("writes nothing when %s, but still shows the footer badge", async (_name, opts) => {
    const { store, ids, alerts, tty } = await mountAttention(opts);
    await act(async () => {
      store.setPendingPermission(ids.Beta!, perm(ids.Beta!, "b1"));
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("◆ 1 needs approval"));
    expect(alerts()).toEqual([]);
  });

  it("wraps OSC 9 notifications once in tmux passthrough with doubled ESC while keeping the separate bell", async () => {
    const prevTmux = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-1000/default,1234,0";
    try {
      const { store, ids, alerts } = await mountAttention();
      await act(async () => {
        store.setPendingPermission(ids.Beta!, perm(ids.Beta!, "b1"));
      });
      await vi.waitFor(() => expect(alerts()).toHaveLength(1));
      expect(alerts()).toEqual(["\x07\x1bPtmux;\x1b\x1b]9;Supergravity: Beta needs approval\x07\x1b\\"]);
    } finally {
      if (prevTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = prevTmux;
    }
  });
});

describe("direct session switching and jump-to-attention (real <App />)", () => {
  it("switches via Alt+1..9, Alt+0 MRU, and Alt+A priority cycling while preserving per-session drafts and rejecting stale same-chunk actions", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const s1 = { ...createSessionState(sid("s-1"), absPath("/workspace/a")), title: "Alpha" };
    const s2 = { ...createSessionState(sid("s-2"), absPath("/workspace/b")), title: "Beta" };
    const s3 = { ...createSessionState(sid("s-3"), absPath("/workspace/c")), title: "Gamma" };
    const s4 = { ...createSessionState(sid("s-4"), absPath("/workspace/d")), title: "Delta" };
    for (const s of [s1, s2, s3, s4]) store.upsertSession(s);
    store.setActiveSession(s1.sessionId);

    const client = layoutClient();
    const tty = await renderTty(React.createElement(App, { store, client, workspaceRoot: wsRoot("/workspace/a") }), {
      columns: 80,
      rows: 22,
    });
    mountedApps.push(tty);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha"));

    await typeUntil(tty, "alpha draft", (f) => f.includes("> alpha draft"));
    await act(async () => {
      tty.stdin.write("\u001b3");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Gamma") && !f.includes("alpha draft"));
    expect(store.getActiveSessionId()).toBe(s3.sessionId);

    await typeUntil(tty, "gamma draft", (f) => f.includes("> gamma draft"));
    await act(async () => {
      tty.stdin.write("\u001b9");
    });
    await flushMicrotasks();
    expect(store.getActiveSessionId()).toBe(s3.sessionId);

    await act(async () => {
      tty.stdin.write("\u001b0");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha") && f.includes("> alpha draft"));
    expect(store.getActiveSessionId()).toBe(s1.sessionId);

    await act(async () => {
      tty.stdin.write("\u001b2");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta"));
    await typeUntil(tty, "beta draft", (f) => f.includes("> beta draft"));

    await act(async () => {
      tty.stdin.write("\u001b1");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha") && f.includes("> alpha draft"));

    // Give Alpha an Alt+S stash alongside its active draft, switch to Beta, then send Alt+1 + Ctrl+C in one chunk.
    await act(async () => {
      tty.stdin.write("\u001bs");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha") && !f.includes("> alpha draft"));
    await typeUntil(tty, "alpha stash", (f) => f.includes("> alpha stash"));
    await act(async () => {
      tty.stdin.write("\u001bs");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha") && f.includes("> alpha draft"));

    await act(async () => {
      tty.stdin.write("\u001b2\r");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta") && f.includes("> beta draft"));
    expect(store.getActiveSessionId()).toBe(s2.sessionId);
    expect(client.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      tty.stdin.write("\u001b1\u0003");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha"));
    expect(store.getActiveSessionId()).toBe(s1.sessionId);
    expect(tty.getLastFrame()).toContain("> alpha draft");
    await act(async () => {
      tty.stdin.write("\u001bs");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("> alpha stash"));
    await act(async () => {
      tty.stdin.write("\u001bs");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("> alpha draft"));

    await act(async () => {
      tty.stdin.write("\u001b2\u001b[27;5;13~");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta") && f.includes("> beta draft"));
    await flushMicrotasks();
    expect(store.getActiveSessionId()).toBe(s2.sessionId);
    expect(client.sendPrompt).not.toHaveBeenCalled();

    await act(async () => {
      tty.stdin.write("\u0015");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta") && !f.includes("beta draft"));

    await act(async () => {
      store.upsertSession({ ...store.getSession(s1.sessionId)!, status: "waiting_input" });
      store.upsertSession({ ...store.getSession(s3.sessionId)!, status: "error", errorMessage: "boom" });
      store.setPendingPermission(s4.sessionId, {
        sessionId: s4.sessionId,
        requestId: "req-4",
        toolCallId: "tc-4",
        title: "Approve Delta",
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      });
    });
    await act(async () => {
      tty.stdin.write("\u001ba");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Delta") && f.includes("Approve Delta"));
    expect(store.getActiveSessionId()).toBe(s4.sessionId);

    await act(async () => {
      tty.stdin.write("\u001b1");
    });
    await flushMicrotasks();
    expect(store.getActiveSessionId()).toBe(s4.sessionId);

    await act(async () => {
      store.setPendingPermission(s4.sessionId, null);
      store.upsertSession({ ...store.getSession(s4.sessionId)!, status: "idle" });
    });
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("Approve Delta"));
    await act(async () => {
      tty.stdin.write("\u001ba");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Alpha") && f.includes("> alpha draft"));
    await act(async () => {
      tty.stdin.write("\u001ba");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Gamma") && f.includes("> gamma draft"));

    await act(async () => {
      tty.stdin.write("\u001b2");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta"));
    await act(async () => {
      tty.stdin.write("!");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("! "));
    await act(async () => {
      tty.stdin.write("\u001b1");
    });
    await flushMicrotasks();
    expect(store.getActiveSessionId()).toBe(s2.sessionId);
    await pressEsc(tty.stdin);

    await act(async () => {
      tty.stdin.write("\u0018");
    });
    await flushMicrotasks();
    await act(async () => {
      tty.stdin.write("\u001b1");
    });
    await flushMicrotasks();
    expect(store.getActiveSessionId()).toBe(s2.sessionId);

    await act(async () => {
      tty.stdin.write("\u001b[D");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Agents") && f.includes("Alpha"));
    const isAlphaSelected = () =>
      tty
        .getLastFrame()
        .split("\n")
        .some((line) => line.includes("›") && line.includes("Alpha"));
    for (let step = 0; step < 5 && !isAlphaSelected(); step += 1) {
      await act(async () => {
        tty.stdin.write("\u001b[B");
      });
      await flushMicrotasks();
    }
    expect(isAlphaSelected()).toBe(true);
    await act(async () => {
      tty.stdin.write("\r");
    });
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("Agents") && f.includes("Alpha"));
    expect(store.getActiveSessionId()).toBe(s1.sessionId);
    await act(async () => {
      tty.stdin.write("\u001b0");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Beta"));
    expect(store.getActiveSessionId()).toBe(s2.sessionId);
  });
});

describe("useLayoutBudget", () => {
  const permission = (options: number, title?: string) =>
    ({
      title,
      options: Array.from({ length: options }, (_, i) => ({
        optionId: `o${i}`,
        name: `Option ${i}`,
        kind: "allow_once",
      })),
    }) as unknown as NonNullable<SessionState["pendingPermission"]>;

  const grid = function* () {
    for (const chrome of ["standard", "compact"] as const)
      for (let rows = 4; rows <= 60; rows += 1)
        for (const columns of [40, 80])
          for (const hasMessages of [false, true])
            for (const hasOverlay of [false, true])
              for (const hasError of [false, true])
                for (const headerScrollsWithChat of [false, true])
                  for (const pendingPermission of [null, permission(2), permission(4, "x ".repeat(120))])
                    for (const dockWantedRows of [0, 30])
                      for (const bannerRows of [0, 3, 5])
                        yield {
                          chrome,
                          rows,
                          columns,
                          hasMessages,
                          hasOverlay: hasOverlay || pendingPermission !== null,
                          hasError,
                          mascotFitsWidth: columns >= 70,
                          pendingPermission,
                          bannerRows,
                          headerScrollsWithChat,
                          dockWantedRows,
                          ...(pendingPermission && !hasOverlay ? { permissionDetailLineCount: 12 } : {}),
                        };
  };

  it("never overcommits rows, starves the chat, or hides the permission details", () => {
    expect(useLayoutBudget).toBe(computeLayoutBudget);
    let cases = 0;
    let failure: { input: unknown; budget: unknown; detail: string } | null = null;
    for (const input of grid()) {
      cases += 1;
      const b = computeLayoutBudget(input);
      const fail = (detail: string): boolean => {
        failure = { input, budget: b, detail };
        return true;
      };
      const restRows = promptRestRows(input.chrome);
      const modalShown = input.pendingPermission !== null && input.permissionDetailLineCount !== undefined;
      if (input.rows < restRows + FOOTER_ROWS + 1 || !modalShown) {
        const expectedTooSmall = input.rows < restRows + FOOTER_ROWS + 1;
        if (
          b.tooSmall !== expectedTooSmall &&
          fail(`tooSmall=${String(b.tooSmall)}, expected=${String(expectedTooSmall)}`)
        ) {
          break;
        }
      }
      if (b.tooSmall) continue;
      const bannerRows = input.bannerRows === 0 ? 0 : b.bannerForm === "full" ? input.bannerRows : 1;
      const free = input.rows - b.headerRows - bannerRows - restRows - FOOTER_ROWS;

      if (free < 0 && fail(`free=${free} < 0`)) break;
      if (b.promptMaxRows < restRows && fail(`promptMaxRows=${b.promptMaxRows} < restRows=${restRows}`)) break;
      if (
        input.chrome === "compact" &&
        b.headerMode !== "line" &&
        b.headerMode !== "hidden" &&
        fail(`compact headerMode=${b.headerMode}`)
      ) {
        break;
      }
      if (
        b.headerRows + bannerRows + b.promptMaxRows + FOOTER_ROWS > input.rows &&
        fail(`total rows > ${input.rows}`)
      ) {
        break;
      }
      if (b.overlayBudgetRows < 1 && fail(`overlayBudgetRows=${b.overlayBudgetRows} < 1`)) break;
      if (b.permissionDetailRows < 0 && fail(`permissionDetailRows=${b.permissionDetailRows} < 0`)) break;
      if (modalShown && input.permissionDetailLineCount! > 0) {
        const minDetail =
          b.permissionForm === "compact" ? 1 : Math.min(MIN_PERMISSION_DETAIL_ROWS, input.permissionDetailLineCount!);
        if (
          b.permissionDetailRows < minDetail &&
          fail(`permissionDetailRows=${b.permissionDetailRows} < ${minDetail}`)
        ) {
          break;
        }
      }
      if (modalShown) {
        const modalRows = permissionModalRows(
          input.pendingPermission!,
          input.permissionDetailLineCount!,
          b.permissionDetailRows,
          input.columns,
          b.permissionForm,
        );
        if (modalRows > free && fail(`permissionModalRows=${modalRows} > free=${free}`)) break;
      }
      if (b.dockMaxRows < 0 && fail(`dockMaxRows=${b.dockMaxRows} < 0`)) break;
      if (b.dockMaxRows > input.dockWantedRows && fail(`dockMaxRows=${b.dockMaxRows} > ${input.dockWantedRows}`)) break;
      if (b.showHeaderMascot) {
        if (b.headerMode !== "full" && fail(`showHeaderMascot with headerMode=${b.headerMode}`)) break;
        if (input.pendingPermission !== null && fail("showHeaderMascot with pendingPermission")) break;
        if (!input.hasMessages && fail("showHeaderMascot without hasMessages")) break;
      }
      if (
        b.headerMode === "full" &&
        input.hasMessages &&
        !input.headerScrollsWithChat &&
        free < MIN_CHAT_ROWS &&
        fail(`free=${free} < MIN_CHAT_ROWS=${MIN_CHAT_ROWS}`)
      ) {
        break;
      }
      if (
        b.headerMode === "full" &&
        input.hasOverlay &&
        !input.headerScrollsWithChat &&
        free < 9 &&
        fail(`overlay free=${free} < 9`)
      ) {
        break;
      }
      if (
        input.pendingPermission !== null &&
        !input.headerScrollsWithChat &&
        (b.headerMode === "full" || b.headerMode === "compact") &&
        b.permissionDetailRows < MIN_MODAL_DETAIL_ROWS &&
        fail(`permissionDetailRows=${b.permissionDetailRows} < MIN_MODAL_DETAIL_ROWS=${MIN_MODAL_DETAIL_ROWS}`)
      ) {
        break;
      }
      if (input.pendingPermission === null) {
        if (input.hasOverlay) {
          if (b.dockMaxRows !== 0 && fail(`overlay dockMaxRows=${b.dockMaxRows} !== 0`)) break;
        } else if (
          b.dockMaxRows > 0 &&
          free - b.dockMaxRows < 3 &&
          fail(`free - dockMaxRows=${free - b.dockMaxRows} < 3`)
        ) {
          break;
        }
      } else if (input.permissionDetailLineCount !== undefined && b.dockMaxRows > 0) {
        const modal = permissionModalRows(
          input.pendingPermission,
          input.permissionDetailLineCount,
          b.permissionDetailRows,
          input.columns,
          b.permissionForm,
        );
        if (modal + b.dockMaxRows > free && fail(`modal + dockMaxRows=${modal + b.dockMaxRows} > free=${free}`)) break;
      }
    }
    expect(failure).toBeNull();
    expect(cases).toBeGreaterThan(10_000);
  });

  it("a prompt and dropdown within promptMaxRows never change the header", () => {
    let cases = 0;
    let failure: { input: unknown; promptRows: number; open: unknown; resting: unknown } | null = null;
    outer: for (const input of grid()) {
      cases += 1;
      const resting = computeLayoutBudget(input);
      if (resting.tooSmall) continue;
      const candidateA = promptRestRows(input.chrome) + 1;
      const candidateB = resting.promptMaxRows;
      const candidates = candidateA === candidateB ? [candidateA] : [candidateA, candidateB];
      for (const promptRows of candidates) {
        const open = computeLayoutBudget({ ...input, promptRows });
        if (
          open.headerMode !== resting.headerMode ||
          open.bannerForm !== resting.bannerForm ||
          open.promptMaxRows !== resting.promptMaxRows
        ) {
          failure = { input, promptRows, open, resting };
          break outer;
        }
      }
    }
    expect(failure).toBeNull();
    expect(cases).toBeGreaterThan(10_000);
  });

  it("a taller terminal never gets a smaller header", () => {
    const rank = { hidden: 0, line: 1, compact: 2, full: 3 } as const;
    let failure: { rows: number; promptRows: number; headerMode: string; prevBest: number } | null = null;
    outer: for (const chrome of ["standard", "compact"] as const)
      for (const hasOverlay of [false, true])
        for (const hasMessages of [false, true])
          for (const pendingPermission of [null, permission(3)])
            for (const bannerRows of [0, 3, 5]) {
              const best = new Map<number, number>();
              for (let rows = 4; rows <= 80; rows += 1)
                for (const promptRows of [3, 6, 12]) {
                  const { headerMode } = computeLayoutBudget({
                    chrome,
                    rows,
                    hasMessages,
                    hasOverlay: hasOverlay || pendingPermission !== null,
                    hasError: false,
                    mascotFitsWidth: true,
                    pendingPermission,
                    bannerRows,
                    headerScrollsWithChat: false,
                    promptRows,
                  });
                  const prevBest = best.get(promptRows) ?? -1;
                  if (rank[headerMode] < prevBest) {
                    failure = { rows, promptRows, headerMode, prevBest };
                    break outer;
                  }
                  best.set(promptRows, rank[headerMode]);
                }
            }
    expect(failure).toBeNull();
  });

  const base = {
    rows: 12,
    hasMessages: true,
    hasOverlay: true,
    hasError: false,
    mascotFitsWidth: true,
    bannerRows: 0,
    headerScrollsWithChat: true,
    dockWantedRows: 11,
  };
  it.each([
    [
      "short permission: dock gets the leftover row",
      { ...base, pendingPermission: perm("s", "p"), permissionDetailLineCount: 0 },
      { dockMaxRows: 1 },
    ],
    [
      "long permission: dock gets nothing",
      { ...base, pendingPermission: perm("s", "p"), permissionDetailLineCount: 40 },
      { dockMaxRows: 0, tooSmall: false },
    ],
    ["other overlays: dock stays at 0", { ...base, pendingPermission: null }, { dockMaxRows: 0 }],
    [
      "headerSize small on a tall terminal: compact, no mascot",
      {
        ...base,
        rows: 40,
        columns: 100,
        hasOverlay: false,
        headerScrollsWithChat: false,
        headerSize: "small" as const,
        pendingPermission: null,
      },
      { headerMode: "compact", showHeaderMascot: false },
    ],
    [
      "headerSize small with a permission: exact modal rows, leftover to the dock",
      {
        ...base,
        rows: 40,
        columns: 100,
        headerScrollsWithChat: false,
        headerSize: "small" as const,
        dockWantedRows: 10,
        pendingPermission: perm("s", "p"),
        permissionDetailLineCount: 2,
      },
      { headerMode: "compact", dockMaxRows: 10 },
    ],
  ])("%s", (_name, input, expected) => {
    expect(computeLayoutBudget(input)).toMatchObject(expected);
  });

  it.each([
    [24, 80, "standard", "full", 15],
    [24, 80, "compact", "line", 20],
    [20, 60, "standard", "full", 11],
    [20, 60, "compact", "line", 16],
    [16, 40, "standard", "compact", 8],
    [16, 40, "compact", "line", 12],
  ] as const)("%i rows at %i columns, %s chrome", (rows, columns, chrome, headerMode, chat) => {
    expect(
      computeLayoutBudget({
        ...base,
        rows,
        columns,
        chrome,
        hasOverlay: false,
        mascotFitsWidth: false,
        headerScrollsWithChat: false,
        dockWantedRows: 0,
        pendingPermission: null,
      }),
    ).toMatchObject({ headerMode, overlayBudgetRows: chat });
  });
});

describe("pure layout math", () => {
  it("adjustScrollWindow keeps the active row visible with minimal movement", () => {
    let failure: {
      prev: number;
      active: number;
      total: number;
      maxVisible: number;
      start: number;
      detail: string;
    } | null = null;
    outer: for (let total = 0; total <= 25; total += 1) {
      for (let maxVisible = 1; maxVisible <= 9; maxVisible += 1) {
        const maxStart = Math.max(0, total - maxVisible);
        for (let prev = -2; prev <= total + 2; prev += 1) {
          for (let active = 0; active < Math.max(total, 1); active += 1) {
            const start = adjustScrollWindow(prev, active, total, maxVisible);
            if (start < 0 || start > maxStart) {
              failure = { prev, active, total, maxVisible, start, detail: `start out of [0, ${maxStart}]` };
              break outer;
            }
            if (total > maxVisible) {
              if (active < start || active >= start + maxVisible) {
                failure = { prev, active, total, maxVisible, start, detail: "active outside visible window" };
                break outer;
              }
              const clamped = Math.max(0, Math.min(prev, maxStart));
              if (active >= clamped && active < clamped + maxVisible && start !== clamped) {
                failure = { prev, active, total, maxVisible, start, detail: `expected clamped=${clamped}` };
                break outer;
              }
            } else if (start !== 0) {
              failure = { prev, active, total, maxVisible, start, detail: "expected start=0 when total <= maxVisible" };
              break outer;
            }
          }
        }
      }
    }
    expect(failure).toBeNull();
  });

  it("collapses whitespace before truncating a single-line description", () => {
    expect(formatSingleLineDescription("Line 1\n  Line 2\tLine 3", 14)).toBe("Line 1 Line 2…");
  });

  it("guards NaN and non-finite inputs in resolvePickerChromeLayout", () => {
    for (const input of [
      { itemCount: 10, fallbackMaxVisible: Number.NaN },
      {
        itemCount: 10,
        fallbackMaxVisible: Number.POSITIVE_INFINITY,
        maxHeightRows: Number.POSITIVE_INFINITY,
      },
    ]) {
      const layout = resolvePickerChromeLayout(input);
      expect(Number.isFinite(layout.maxVisibleItems)).toBe(true);
      expect(layout.maxVisibleItems).toBeGreaterThanOrEqual(1);
      expect(layout.showBorder).toBe(true);
    }
    expect(
      resolvePickerChromeLayout({
        itemCount: 10,
        fallbackMaxVisible: 6,
        maxHeightRows: Number.NaN,
        hasFooter: true,
      }),
    ).toEqual({
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      showFooter: true,
      combineIndicators: false,
      showIndicators: true,
      maxVisibleItems: 6,
    });
  });
});

describe("TaskChecklist", () => {
  it("keeps the in-progress step visible even when it does not fit", async () => {
    expect((await frameOf(<TaskChecklist maxRows={2} steps={eight} />)).split("\n")).toEqual([
      "▎ Tasks  ━━━━━━╺━  6/8 steps · +7 hidden",
      "▎ ◌ s7",
    ]);
  });

  const five = stepsOf(5, 2, (i) => `step-${i + 1}`);
  const twenty = stepsOf(20, 1, (i) => `p${i}`);
  it.each([
    [
      "8 steps at 4 rows: earlier steps collapse",
      eight,
      4,
      ["▎ Tasks  ━━━━━━╺━  6/8 steps", "▎ ⋮ 6 earlier", "▎ ◌ s7", "▎ ○ s8"],
    ],
    ["5 steps at 2 rows: hidden count", five, 2, ["▎ Tasks  ━━━╺━━━━  2/5 steps · +4 hidden", "▎ ◌ step-3"]],
    [
      "5 steps at 3 rows: earlier and more",
      five,
      3,
      ["▎ Tasks  ━━━╺━━━━  2/5 steps", "▎ ⋮ 2 earlier · 2 more", "▎ ◌ step-3"],
    ],
    [
      "20 steps at 6 rows: trailing pending steps collapse",
      twenty,
      6,
      ["▎ Tasks  ━━━━━━━━  1/20 steps", "▎ ⋮ 1 earlier", "▎ ◌ p1", "▎ ○ p2", "▎ ○ p3", "▎ ⋮ 16 more"],
    ],
    ["8 steps at 1 row: progress line only", eight, 1, ["▎ Tasks  ━━━━━━╺━  6/8 steps"]],
    ["0 rows: nothing", eight, 0, [""]],
  ])("%s", async (_name, steps, maxRows, expected) => {
    expect((await frameOf(<TaskChecklist maxRows={maxRows} steps={steps} />)).split("\n")).toEqual(expected);
  });

  it("never exceeds maxRows and keeps the active step from 2 rows up", async () => {
    for (let rows = 1; rows <= 12; rows += 1) {
      const out = await frameOf(<TaskChecklist maxRows={rows} steps={eight} />);
      expect(out.split("\n").length).toBeLessThanOrEqual(rows);
      if (rows >= 2) expect(out).toContain("◌ s7");
    }
  });
});

describe("ActivityDock", () => {
  const busy = dockSession({
    taskSteps: steps8.slice(0, 6),
    activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
  });
  it.each([
    [0, (out: string) => expect(out).toBe("")],
    [1, (out: string) => expect(out).toBe("Tasks 3/6 · 2 subagents")],
    [2, (out: string) => expect(out).toBe("Tasks 3/6 · 2 subagents")],
    [3, (out: string) => expect(out).not.toBe("Tasks 3/6 · 2 subagents")],
    [
      8,
      (out: string) => {
        expect(out).toContain("3/6 steps");
        expect(out).toContain("◇ Lister · working");
        expect(out).toContain("◇ Writer · working");
      },
    ],
  ])("windows the checklist and subagent strip at maxRows %i", async (maxRows, check) => {
    const out = await frameOf(<ActivityDock session={busy} maxRows={maxRows} />);
    expect(out.split("\n").length).toBeLessThanOrEqual(Math.max(1, maxRows));
    check(out);
  });

  it("shows running subagents and swarm agents, hides finished subagents, and renders every step status", async () => {
    const running = dockSession({
      activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
    });
    expect((await frameOf(<ActivityDock session={running} maxRows={6} />)).split("\n")).toEqual([
      "◇ Lister · working",
      "◇ Writer · working",
    ]);
    const done = dockSession({
      activeTurn: turn([sub("a", "Lister", "completed"), sub("b", "Writer", "failed")]),
    });
    expect(await frameOf(<ActivityDock session={done} maxRows={6} />)).toBe("");

    const swarm: ToolCallRecord[] = [
      { ...sub("sw-1", "worker-1", "completed"), name: "swarm", title: "Run swarm" },
      { ...sub("sw-2", "worker-2", "in_progress"), name: "swarm", title: "Run swarm" },
    ];
    for (const node of [
      <SubagentStrip toolCalls={swarm} maxRows={6} />,
      <ActivityDock session={dockSession({ activeTurn: turn(swarm) })} maxRows={6} />,
    ]) {
      const out = await frameOf(node);
      for (const text of ["swarm 1/2 done", "worker-1", "worker-2"]) expect(out).toContain(text);
    }

    const mixed: TaskStep[] = [
      { title: "ok", status: "done" },
      { title: "bad", status: "failed" },
      { title: "skip", status: "skipped" },
      { title: "stop", status: "cancelled" },
      { title: "run", status: "in_progress" },
    ];
    const out = await frameOf(<TaskChecklist maxRows={10} steps={mixed} />);
    for (const text of ["1/5 steps", "✓ ok", "✗ bad", "– skip", "⊘ stop", "◌ run"]) {
      expect(out).toContain(text);
    }
  });
});

const GLYPHS = { used: "█", threshold: "┆", free: "░" } as const;
const gridText = (grid: readonly (readonly GridCell[])[]): string[] =>
  grid.map((row) => row.map((cell) => GLYPHS[cell]).join(""));
const count = (text: string, ch: string) => Array.from(text).filter((c) => c === ch).length;

describe("buildOccupancyGrid", () => {
  it("builds a 20x3 grid proportional to occupancy, a 20x1 compact grid, and guards a zero size", () => {
    const empty = gridText(buildOccupancyGrid(0, 1_000_000, 1_000_000));
    expect(empty).toHaveLength(3);
    expect(empty.every((row) => Array.from(row).length === 20)).toBe(true);
    expect(empty.join("")).toBe("░".repeat(60));
    const quarter = gridText(buildOccupancyGrid(250_000, 1_000_000, 1_000_000)).join("");
    expect([count(quarter, "█"), count(quarter, "░"), count(quarter, "┆")]).toEqual([15, 45, 0]);
    expect(gridText(buildOccupancyGrid(1_000_000, 1_000_000, 1_000_000)).join("")).toBe("█".repeat(60));

    const compact = buildOccupancyGrid(500_000, 1_000_000, 1_000_000, 20, 1);
    expect(gridText(compact)).toEqual(["█".repeat(10) + "░".repeat(10)]);
    const zeroSize = buildOccupancyGrid(100, 0, 400_000);
    expect(zeroSize).toHaveLength(3);
    expect(gridText(zeroSize).join("")).toBe("░".repeat(60));
  });

  it("places a threshold marker (┆) when the auto-compact window is below 100% and omits it at 100%", () => {
    const chars = Array.from(gridText(buildOccupancyGrid(250_000, 1_000_000, 400_000)).join(""));
    expect(chars).toHaveLength(60);
    expect([count(chars.join(""), "█"), count(chars.join(""), "┆"), count(chars.join(""), "░")]).toEqual([15, 1, 44]);
    expect(chars.indexOf("┆")).toBe(24);
    expect(gridText(buildOccupancyGrid(50_000, 200_000, 200_000)).join("")).not.toContain("┆");
  });
});

describe("<ContextPanel />", () => {
  it.each([
    [0, 0],
    [24, 1],
    [32, 3],
    [80, 16],
  ] as const)("fits estimates at %i columns and %i rows", async (columns, rows) => {
    const session = createSessionState(sid("compact"), absPath("/workspace"), { modelId: "model" });
    const frame = await frameOf(
      <ContextPanel
        session={{ ...session, contextUsage: { used: 10, size: 100 } }}
        estimate="Estimated text"
        columns={columns}
        maxHeightRows={rows}
        launchAutoCompact={null}
        onClose={vi.fn()}
      />,
    );
    expect(frame.includes("Estimated text")).toBe(rows === 16);
    expect(frame.trim() ? frame.split("\n").length : 0).toBeLessThanOrEqual(rows);
  });

  it("shows the grid, used and free tokens and the auto-compact line, honoring valid overrides only", async () => {
    const session = createSessionState(sid("sess-1"), absPath("/workspace/supergravity"), {
      modelId: "gemini-2.5-pro",
      availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    });
    const panel = (contextUsage: SessionState["contextUsage"], override: string | null) =>
      frameOf(
        <ContextPanel
          session={{ ...session, contextUsage }}
          launchAutoCompact={override === null ? null : parseAutoCompactOverride(override)}
          columns={80}
          onClose={vi.fn()}
        />,
      );
    const usage = { used: 300_000, size: 1_048_576 };
    const frame = await panel(usage, null);
    for (const text of [
      "Context usage — Gemini 2.5 Pro",
      "Esc close",
      "█",
      "░",
      "┆",
      "300,000 / 1,048,576 tokens (28.6%)",
      "Free: 748,576 tokens (71.4%)",
      "75% of auto-compact (400k) · model window 1.0M",
      "No completed turns yet",
    ]) {
      expect(frame).toContain(text);
    }
    expect(frame).not.toMatch(/System prompt|MCP tools|Memory files|System tools/i);

    const custom = await panel(usage, "600K");
    expect(custom).toContain("50% of auto-compact (600K)");
    expect(custom.toLowerCase()).toContain("custom");
    const invalid = await panel(usage, "off");
    expect(invalid).toContain("75% of auto-compact (400k)");
    expect(invalid.toLowerCase()).not.toContain("custom");
    const pct = await panel({ used: Math.round(1_048_576 * 0.4), size: 1_048_576 }, "80%");
    expect(pct).toContain("50% of auto-compact (80%)");
    expect(pct.toLowerCase()).toContain("custom");
  });
});

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

function bucket(window: "5h" | "weekly", used: number, resetTime: string | null): QuotaBucket {
  return {
    id: `g-${window}`,
    window,
    remainingFraction: 1 - used / 100,
    usedFraction: used / 100,
    usedPercent: used,
    resetTime,
  };
}

function makeState(over: Partial<QuotaViewState> = {}, fetchedAt = NOW): QuotaViewState {
  return {
    enabled: true,
    loading: false,
    error: null,
    snapshot: {
      fetchedAt,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            bucket("5h", 2, iso(4 * 60 * MIN + 4 * MIN + 10_000)),
            bucket("weekly", 1, iso((6 * 24 + 23) * 60 * MIN + 5 * MIN)),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [bucket("5h", 0, null), bucket("weekly", 0, null)],
        },
      ],
    },
    ...over,
  };
}

describe("usage colors", () => {
  it("usageColor rises with the percent, uses 4 steps on ansi16, nothing without color, and treats NaN as 0", () => {
    const truecolor = [0, 25, 50, 51, 75, 100].map((p) => usageColor(p, "truecolor"));
    expect(new Set(truecolor).size).toBe(truecolor.length);
    const steps = [0, 30, 60, 100].map((p) => usageColor(p, "ansi16"));
    expect(new Set(steps).size).toBe(4);
    expect(usageColor(NaN, "ansi16")).toBe(usageColor(0, "ansi16"));
    expect(usageColor(50, "none")).toBeUndefined();
    expect(contextLevelColor(3, "none")).toBeUndefined();
  });

  it.each([
    [0, 0],
    [25, 0],
    [26, 1],
    [50, 1],
    [51, 2],
    [89, 2],
    [90, 3],
    [100, 3],
    [NaN, 0],
    [-5, 0],
  ])("contextLevel(%d) is %i", (percent, level) => {
    expect(contextLevel(percent)).toBe(level);
  });
});

describe("quota-format", () => {
  it("formatQuotaBar fills cells by % used, never full below 100 or empty above 0", () => {
    expect(formatQuotaBar(0, 10)).toEqual({ filled: "", empty: "░".repeat(10) });
    expect(formatQuotaBar(100, 10)).toEqual({ filled: "█".repeat(10), empty: "" });
    expect(formatQuotaBar(63, 10)).toEqual({ filled: "█".repeat(6), empty: "░".repeat(4) });
    expect(formatQuotaBar(1, 10).filled).toBe("█");
    expect(formatQuotaBar(99.9, 10).empty).toBe("░");
    expect(formatQuotaBar(150, 4).filled).toBe("████");
    expect(formatQuotaBar(-5, 4).empty).toBe("░░░░");
  });

  const withClaude5h = (used: number, reset: string | null = null) => {
    const s = makeState();
    s.snapshot!.groups[1]!.buckets[0] = bucket("5h", used, reset);
    return s;
  };
  const geminiWeekly85 = () => {
    const s = makeState();
    s.snapshot!.groups[0]!.buckets[1] = bucket("weekly", 85, iso(MIN * 90));
    return s;
  };
  it.each([
    ["active Gemini pool", makeState(), "gemini-4-neon-high", { text: "5h 2% used", percent: 2, dim: false }],
    ["Helium uses Gemini even with higher Claude usage", withClaude5h(50), "gemini-helium-xhigh", { percent: 2 }],
    ["orchestrator counts as Gemini", makeState(), "gemini-pro-orchestrator-neon", { text: "5h 2% used" }],
    ["active Claude pool", makeState(), "claude-opus-5-5-medium", { text: "5h 0% used", percent: 0, dim: false }],
    ["no model: highest-used pool", makeState(), undefined, { text: "5h 2% used" }],
    ["unknown model: highest-used pool", makeState(), "mystery", { text: "5h 2% used" }],
    ["empty model: highest-used pool (Claude)", withClaude5h(50), "", { text: "5h 50% used" }],
    ["unknown model: highest-used pool (Claude)", withClaude5h(50), "mystery", { text: "5h 50% used" }],
    [
      "weekly bucket wins when higher",
      geminiWeekly85(),
      "gemini-x",
      { text: "Weekly 85% used", percent: 85, dim: false },
    ],
    ["high Claude usage", withClaude5h(95, iso(MIN)), "claude-x", { text: "5h 95% used", percent: 95 }],
    ["stale snapshot is dim", makeState({}, NOW - QUOTA_STALE_MS - 1), undefined, { dim: true }],
    ["disabled", makeState({ enabled: false }), undefined, null],
    ["too old", makeState({ error: "too_old" }), undefined, null],
    ["no snapshot", makeState({ snapshot: null }), undefined, null],
    ["no state", null, undefined, null],
  ])("formatStatusLineQuota: %s", (_name, state, modelId, expected) => {
    const result = formatStatusLineQuota(state, { ...(modelId !== undefined ? { modelId } : {}), now: NOW });
    if (expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject(expected);
  });

  it("formatQuotaError gives each error kind its own message", () => {
    const kinds: QuotaErrorKind[] = ["too_old", "auth", "timeout", "error"];
    const messages = kinds.map(formatQuotaError);
    expect(messages.every((m) => m.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(kinds.length);
  });
});

describe("Footer", () => {
  interface FooterRow {
    props?: Partial<React.ComponentProps<typeof Footer>>;
    columns?: number;
    advanceMs?: number;
    shows: string[];
    hides: string[];
  }
  const remote = {
    modelId: "gemini-4",
    contextUsage: { used: 42_000, size: 1_048_576 },
    launchAutoCompact: parseAutoCompactOverride("1M"),
    quotaState: makeState({}, Date.now()),
    remoteActive: true,
  };
  const ROTATING = ["/usage · /quota", "/model · /mode", "Ctrl+C×2", "← sessions"];
  it.each<[string, FooterRow]>([
    [
      "90 cols: everything fits",
      {
        props: remote,
        columns: 90,
        shows: ["Ctx: 42k / 1.0M", "? for shortcuts", "⇄ remote", "5h 2% used"],
        hides: [],
      },
    ],
    [
      "55 cols: both quota windows take priority over the shortcut",
      { props: remote, columns: 55, shows: ["Ctx: 42k / 1.0M", "5h 2%", "7d 1%"], hides: ["? for shortcuts"] },
    ],
    [
      "40 cols: quota and the hint go, Ctx stays",
      {
        props: { modelId: "gemini-4", contextUsage: { used: 1000, size: 2000 }, quotaState: makeState({}, Date.now()) },
        columns: 40,
        shows: ["Ctx: 1k / 2k"],
        hides: ["shortcuts", "5h"],
      },
    ],
    [
      "no rotating slash-command hints, even after 15 s",
      { props: remote, columns: 120, advanceMs: 15_000, shows: ["Ctx:"], hides: ROTATING },
    ],
    ["running turn: Esc to interrupt", { props: { isTurnRunning: true }, shows: ["Esc to interrupt"], hides: [] }],
    [
      "running turn with a notice: the notice wins",
      {
        props: { isTurnRunning: true, notice: "Interrupting…" },
        shows: ["Interrupting…"],
        hides: ["Esc to interrupt"],
      },
    ],
  ])("%s", (_name, row) => {
    if (row.advanceMs) vi.useFakeTimers();
    const inst = render(
      <Footer
        modeId="default"
        availableModes={[]}
        contextUsage={null}
        launchAutoCompact={null}
        {...(row.columns ? { columns: row.columns } : {})}
        {...row.props}
      />,
    );
    if (row.advanceMs) {
      act(() => {
        vi.advanceTimersByTime(row.advanceMs!);
      });
    }
    const frame = inst.lastFrame() ?? "";
    for (const text of row.shows) expect(frame).toContain(text);
    for (const text of row.hides) expect(frame).not.toContain(text);
  });

  it("shows Ctx in tokens against the auto-compact window, without a percent", () => {
    const ctx = (contextUsage: { used: number; size: number }, override: string | null) =>
      render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={contextUsage}
          launchAutoCompact={override === null ? null : parseAutoCompactOverride(override)}
        />,
      ).lastFrame() ?? "";
    const custom = ctx({ used: 300_000, size: 1_048_576 }, "600K");
    expect(custom).toContain("Ctx: 300k / 600k");
    expect(custom).not.toContain("%");
    const pct = ctx({ used: Math.round(1_048_576 * 0.4), size: 1_048_576 }, "80%");
    expect(pct).toContain("Ctx: 419k / 839k");
    expect(pct).not.toContain("%");
    const noWindow = ctx({ used: 42_000, size: 0 }, null);
    expect(noWindow).toContain("Ctx: 42k");
    expect(noWindow).not.toContain("0K");

    expect(formatStatusLineContext(null, null)).toEqual({ text: "Ctx: —", level: 0 });
    expect(formatStatusLineContext({ used: 42_000, size: 1_048_576 }, parseAutoCompactOverride("1M"))).toEqual({
      text: "Ctx: 42k / 1.0M",
      level: 0,
    });
    expect(formatStatusLineContext({ used: 320_000, size: 1_048_576 }, null)).toEqual({
      text: "Ctx: 320k / 400k",
      level: 2,
    });
    expect(formatStatusLineContext({ used: 380_000, size: 1_048_576 }, null)).toEqual({
      text: "Ctx: 380k / 400k",
      level: 3,
    });
  });

  const plan = {
    modeText: "▸▸ accept-edits",
    canCycle: true,
    hintText: "? for shortcuts",
    hintIsNotice: false,
    remoteText: null,
    usageText: "Gem 42%",
    ctxText: "Ctx: 12k / 400k",
  };
  const NOTICE = "Press Ctrl+C again to exit";
  it.each([
    [
      "120 cols: everything",
      { ...plan, columns: 120 },
      {
        modeText: "▸▸ accept-edits",
        showMode: true,
        hintText: "? for shortcuts",
        showCycle: true,
        showHint: true,
        showAttention: false,
        showRemote: false,
        showUsage: true,
      },
    ],
    ["80 cols: cycle hint goes first", { ...plan, columns: 80 }, { showCycle: false, showHint: true, showUsage: true }],
    ["60 cols: then usage", { ...plan, columns: 60 }, { showCycle: false, showUsage: false, showHint: true }],
    [
      "30 cols: then the hint; the mode is truncated",
      { ...plan, columns: 30 },
      {
        modeText: "▸▸ accept-…",
        showMode: true,
        hintText: "? for shortcuts",
        showCycle: false,
        showHint: false,
        showAttention: false,
        showRemote: false,
        showUsage: false,
      },
    ],
    [
      "70 cols: remote goes before usage",
      { ...plan, remoteText: "⇄ remote", columns: 70 },
      { showRemote: false, showUsage: true },
    ],
    [
      "50 cols notice: replaces the mode",
      { ...plan, hintText: NOTICE, hintIsNotice: true, columns: 50 },
      { showMode: false, showHint: true, hintText: NOTICE, showUsage: false },
    ],
    [
      "60 cols attention: kept above hints, remote and usage",
      { ...plan, attentionText: "◆ 1 needs approval", remoteText: "⇄ remote", columns: 60 },
      { showAttention: true, showRemote: false, showUsage: false, showHint: false },
    ],
  ])("planFooter %s", (_name, input, expected) => {
    expect(planFooter(input)).toMatchObject(expected);
  });

  it("planFooter never drops a notice: at 30 cols it is truncated to fit beside Ctx", () => {
    const tight = planFooter({ ...plan, hintText: NOTICE, hintIsNotice: true, columns: 30 });
    expect(tight).toMatchObject({ showMode: false, showHint: true });
    expect(tight.hintText.endsWith("…")).toBe(true);
    expect(stringWidth(tight.hintText)).toBeLessThanOrEqual(30 - 4 - stringWidth(plan.ctxText));
  });

  it.each([
    [{ needsApproval: 1, needsInput: 2 }, "◆ 1 needs approval"],
    [{ needsApproval: 0, needsInput: 2 }, "◈ 2 need input"],
  ])("renders the background attention badge %o", (backgroundAttention, text) => {
    const frame = plainFrame(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <Footer
          modeId="auto"
          availableModes={[{ id: "auto", name: "Auto" }]}
          contextUsage={{ used: 1000, size: 100000 }}
          launchAutoCompact={null}
          backgroundAttention={backgroundAttention}
          columns={90}
        />
      </ThemeProvider>,
    );
    expect(frame).toContain(text);
  });

  it.each([
    ["accept-edits", [], "▸▸", "accept-edits"],
    ["auto", [], "▸▸", "auto"],
    ["plan", [], "▸▸", "plan"],
    ["default", [], "▸", "default"],
    ["custom-mode", [{ id: "custom-mode", name: "Custom Mode" }], "▸▸", "Custom Mode"],
    ["custom-mode", [], "▸▸", "custom-mode"],
  ])("formatModeDisplay(%s) uses agy's prefix and label", (modeId, modes, prefix, label) => {
    for (const colorMode of ["truecolor", "ansi16", "none"] as const) {
      const display = formatModeDisplay(modeId, modes, { colorMode });
      expect(display).toMatchObject({ prefix, label });
      if (colorMode === "none") expect(display.color).toBeUndefined();
    }
  });
});

describe("model art", () => {
  it.each<[string, ModelArtKey]>([
    ["gemini-4-neon", "neon"],
    ["gemini-4-neon-high", "neon"],
    ["gemini-4-carbon", "carbon"],
    ["gemini-4-carbon-xhigh", "carbon"],
    ["gemini-helium-high", "helium"],
    ["gemini-4-hydrogen", "hydrogen"],
    ["gemini-4-hydrogen-low", "hydrogen"],
    ["gemini-4-argon", "argon"],
    ["gemini-pro-orchestrator-neon", "orch-neon"],
    ["gemini-pro-orchestrator", "orch-carbon"],
    ["gemini-pro-orchestrator-argon", "orch-argon"],
    ["claude-opus-5-5", "opus"],
    ["claude-opus-5-5-max", "opus"],
    ["claude-sonnet-5-5", "sonnet"],
    ["claude-sonnet-5-5-medium", "sonnet"],
    ["unknown-model", "default"],
    ["", "default"],
  ])("resolveModelArtKey(%j) is %s", (modelId, key) => {
    expect(resolveModelArtKey(modelId)).toBe(key);
  });

  const art = (modelId: string, size: "small" | "normal" | "big", columns?: number) =>
    plainFrame(
      <ThemeProvider modelId={modelId} colorMode="truecolor">
        <ModelArt modelId={modelId} state="idle" size={size} {...(columns ? { columns } : {})} />
      </ThemeProvider>,
    ).split("\n");
  it.each([
    ["small gemini-4-neon", "gemini-4-neon", "small", undefined, 2, 5, ["10", "Ne"]],
    ["small orchestrator-neon", "gemini-pro-orchestrator-neon", "small", undefined, 2, 5, ["OR", "Ne"]],
    ["small claude-opus-5-5", "claude-opus-5-5", "small", undefined, 2, 5, ["5.5", "Op"]],
    ["normal gemini-4-neon", "gemini-4-neon", "normal", undefined, 3, 11, ["10 20.18", "Ne", "Neon"]],
    ["normal gemini-helium", "gemini-helium", "normal", undefined, 3, 11, ["2 4.00", "He", "Helium"]],
    ["normal gemini-4-hydrogen", "gemini-4-hydrogen", "normal", undefined, 3, 11, ["1 1.01", "H", "Hydrogen"]],
    ["normal gemini-4-carbon", "gemini-4-carbon", "normal", undefined, 3, 11, ["6 12.01", "C", "Carbon"]],
    ["normal gemini-4-argon", "gemini-4-argon", "normal", undefined, 3, 11, ["18 39.95", "Ar", "Argon"]],
    ["normal claude-opus-5-5", "claude-opus-5-5", "normal", undefined, 3, 11, ["5.5 CLD", "Op", "Opus"]],
    ["normal unknown model: safe fallback", "future-model-9", "normal", undefined, 3, 11, []],
    ["big at 64 cols: Big logo", "gemini-4-neon", "big", 64, 9, 64, []],
    ["big at 63 cols: Normal tile", "gemini-4-neon", "big", 63, 3, 11, ["", "", "Neon"]],
  ] as const)("%s", (_name, modelId, size, columns, rows, width, parts) => {
    const lines = art(modelId, size, columns);
    expect(lines).toHaveLength(rows);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(width);
    parts.forEach((part, i) => {
      for (const word of part.split(" ").filter(Boolean)) expect(lines[i]).toContain(word);
    });
  });

  it("big at 39 cols is the plain symbol; every model key has 9-row Big art in both palettes", () => {
    expect(art("gemini-4-neon", "big", 39).join("\n").trim()).toBe("Ne");
    const spec = resolveModelTileSpec("future-model-9");
    expect(spec.small.top.length).toBeGreaterThan(0);
    expect(spec.normal.symbol.length).toBeGreaterThan(0);
    const keys: ModelArtKey[] = [
      "neon",
      "carbon",
      "helium",
      "hydrogen",
      "argon",
      "orch-neon",
      "orch-carbon",
      "orch-argon",
      "opus",
      "sonnet",
      "default",
    ];
    for (const key of keys) {
      for (const mode of ["truecolor", "ansi256"] as const) {
        expect(getModelBigArtLines(key, mode, 0)).toHaveLength(9);
      }
    }
  });

  it("NO_COLOR renders static art with a | rail and no animation subscription", () => {
    const clock = new AnimationClock({ intervalMs: 60, enabled: true });
    const big =
      render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="none">
          <ModelArt modelId="gemini-4-neon" effort="xhigh" state="working" size="big" columns={64} clock={clock} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(big).not.toMatch(/\x1b\[/);
    expect(clock.getSubscriberCount()).toBe(0);
    const small =
      render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="none">
          <ModelArt modelId="gemini-4-neon" state="idle" size="small" />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(small.split("\n")).toEqual(["|10", "|Ne"]);
  });

  it("derives ModelArt big mode from theme.colorMode, maps ansi16 to monochrome fallback, and adapts light tile colors", () => {
    const prevColorterm = process.env.COLORTERM;
    const prevLevel = chalk.level;
    process.env.COLORTERM = "truecolor";
    chalk.level = 3;
    try {
      const truecolorBig =
        render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
            <ModelArt modelId="gemini-4-neon" state="idle" size="big" columns={64} />
          </ThemeProvider>,
        ).lastFrame() ?? "";
      expect(truecolorBig).toMatch(/\u001b\[38;2;/);

      const ansi16Big =
        render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="ansi16">
            <ModelArt modelId="gemini-4-neon" state="idle" size="big" columns={64} />
          </ThemeProvider>,
        ).lastFrame() ?? "";
      expect(ansi16Big).not.toMatch(/\u001b\[38;2;/);
      expect(ansi16Big).not.toMatch(/\u001b\[38;5;/);
      expect(ansi16Big.split("\n")).toHaveLength(9);

      const darkTile =
        render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor" background="dark">
            <ModelArt modelId="gemini-4-neon" state="idle" size="normal" />
          </ThemeProvider>,
        ).lastFrame() ?? "";
      const lightTile =
        render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor" background="light">
            <ModelArt modelId="gemini-4-neon" state="idle" size="normal" />
          </ThemeProvider>,
        ).lastFrame() ?? "";
      expect(darkTile).toMatch(/\u001b\[48;2;/);
      expect(lightTile).toMatch(/\u001b\[48;2;/);
      expect(lightTile).not.toBe(darkTile);
      expect(stripAnsi(lightTile)).toBe(stripAnsi(darkTile));
    } finally {
      chalk.level = prevLevel;
      if (prevColorterm === undefined) delete process.env.COLORTERM;
      else process.env.COLORTERM = prevColorterm;
    }
  });

  it("subscribes to the clock while working at high effort, and an idle tile only after a click inside it", async () => {
    const clock = new AnimationClock({ intervalMs: 60, enabled: true });
    const working = render(
      <ThemeProvider modelId="gemini-4-neon" effort="xhigh" colorMode="truecolor">
        <ModelArt modelId="gemini-4-neon" effort="xhigh" state="working" size="big" columns={64} clock={clock} />
      </ThemeProvider>,
    );
    expect(clock.getSubscriberCount()).toBe(1);
    working.unmount();
    expect(clock.getSubscriberCount()).toBe(0);

    const idleClock = new AnimationClock({ intervalMs: 60, enabled: true });
    const idleTty = await renderTty(
      <ThemeProvider modelId="gemini-4-neon" effort="high" colorMode="truecolor">
        <ModelArt
          modelId="gemini-4-neon"
          effort="high"
          state="idle"
          size="big"
          columns={64}
          mouseEnabled
          clock={idleClock}
        />
      </ThemeProvider>,
      { columns: 80, rows: 15 },
    );
    try {
      expect(idleClock.getSubscriberCount()).toBe(0);
      await act(async () => {
        idleTty.stdin.write("\x1b[<0;5;3M");
      });
      expect(idleClock.getSubscriberCount()).toBe(1);
    } finally {
      await idleTty.unmount();
    }
  });
});

describe("<Header />", () => {
  it("formatWorkspaceFolderName returns the workspace folder basename and handles edge cases", () => {
    expect(formatWorkspaceFolderName("/home/joao/Projects/Anti-friction")).toBe("Anti-friction");
    expect(formatWorkspaceFolderName("/home/joao/Projects/Anti-friction/")).toBe("Anti-friction");
    expect(formatWorkspaceFolderName("/")).toBe("/");
    expect(formatWorkspaceFolderName("")).toBe("");
  });

  const neon = (over: Partial<SessionState> = {}): SessionState => ({
    ...createSessionState(sid("s1"), absPath("/home/joao/Projects/Anti-friction")),
    title: "Refactor header",
    modelId: "gemini-4-neon",
    thoughtLevel: "high",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ],
    ...over,
  });
  const pair = {
    plannerModelId: "gemini-4-neon",
    plannerEffort: "medium",
    builderModelId: "gemini-4-hydrogen",
    builderEffort: "medium",
  };
  const NEVER = ["/home/", "Mode:", "Thinking:", "/permissions-mode", "Esc Cancel"];
  it.each([
    [
      "full",
      { session: neon() },
      5,
      ["10", "Ne", "Neon", "Supergravity", "Refactor header", "Gemini 4 Neon · high", "Anti-friction"],
      NEVER,
    ],
    [
      "compact",
      { session: neon(), mode: "compact" },
      HEADER_COMPACT_ROWS,
      ["10", "Ne", "Refactor header", "Gemini 4 Neon · high", "Anti-friction"],
      NEVER,
    ],
    ["unnamed session", { session: neon({ title: "" }) }, 5, ["Current chat"], []],
    [
      "extra directories, finished turn",
      { session: neon({ additionalDirectories: [absPath("/a"), absPath("/b")], status: "done" }) },
      5,
      ["Anti-friction  +2 dirs", "Done"],
      [],
    ],
    [
      "compact at 40 cols keeps the tile",
      { session: neon(), mode: "compact", columns: 40 },
      HEADER_COMPACT_ROWS,
      ["10", "Ne"],
      [],
    ],
    [
      "compact at 39 cols hides the tile",
      { session: neon(), mode: "compact", columns: 39 },
      HEADER_COMPACT_ROWS,
      ["Refactor header"],
      ["10"],
    ],
    [
      "full with agy",
      { session: neon(), columns: 80, agyVersion: "1.9.8" },
      5,
      ["Gemini 4 Neon · high", "agy 1.9.8"],
      ["unavailable"],
    ],
    [
      "wide model drops version",
      { session: neon({ modelId: "界".repeat(15) }), showMascot: false, columns: 46, agyVersion: "1.9.8" },
      5,
      ["界界", "high"],
      ["agy"],
    ],
    [
      "long model drops version",
      { session: neon({ modelId: "M".repeat(120) }), columns: 80, agyVersion: "1.9.8" },
      5,
      ["MMMM"],
      ["agy"],
    ],
    ["compact omits version", { session: neon(), mode: "compact", agyVersion: "1.9.8" }, 4, ["Neon"], ["agy"]],
    ["line omits version", { session: neon(), mode: "line", agyVersion: "1.9.8" }, 1, ["Idle"], ["agy"]],
    ["full with a branch", { session: neon(), branch: "feat/x" }, 5, ["Anti-friction · feat/x"], []],
    [
      "compact with a branch",
      { session: neon(), mode: "compact", branch: "feat/x" },
      HEADER_COMPACT_ROWS,
      ["Anti-friction · feat/x"],
      [],
    ],
    [
      "a narrow compact header drops the branch first",
      { session: neon(), mode: "compact", columns: 44, branch: "feat/long-branch-name" },
      HEADER_COMPACT_ROWS,
      ["Gemini 4 Neon · high · Anti-friction"],
      ["feat/"],
    ],
    [
      "the standard line is the title alone",
      { session: neon(), mode: "line", branch: "feat/x" },
      1,
      ["Refactor header", "Idle"],
      ["feat/x", "Gemini"],
    ],
    [
      "the compact-chrome line adds branch, model and effort",
      { session: neon(), mode: "line", chrome: "compact", columns: 100, branch: "feat/x" },
      1,
      ["Refactor header · feat/x · Gemini 4 Neon · high", "Idle"],
      ["Anti-friction"],
    ],
    [
      "a narrow compact-chrome line drops the branch first",
      { session: neon(), mode: "line", chrome: "compact", columns: 50, branch: "feat/x" },
      1,
      ["Refactor header · Gemini 4 Neon · high", "Idle"],
      ["feat/x"],
    ],
    [
      "then the effort and the model, before the title",
      { session: neon(), mode: "line", chrome: "compact", columns: 36, branch: "feat/x" },
      1,
      ["Refactor header", "Idle"],
      ["feat/x", "Gemini", "high"],
    ],
    [
      "orchestrator pair",
      { session: neon({ role: "planner", thoughtLevel: "medium" }), orchestratorPair: pair },
      5,
      ["Orchestrator · Neon(med) → Hydrogen(med)", "OR", "Or", "Orch"],
      ["Gemini 4 Neon"],
    ],
    [
      "orchestrator pair, compact",
      { session: neon({ role: "planner", thoughtLevel: "medium" }), orchestratorPair: pair, mode: "compact" },
      HEADER_COMPACT_ROWS,
      ["Orchestrator · Neon(med) → Hydrogen(med)", "OR", "Or"],
      [],
    ],
  ] as const)("%s", (_name, props, rows, shows, hides) => {
    const lines = plainFrame(
      <ThemeProvider modelId={"orchestratorPair" in props ? "orchestrator" : "gemini-4-neon"} colorMode="truecolor">
        <Header {...(props as React.ComponentProps<typeof Header>)} />
      </ThemeProvider>,
    ).split("\n");
    const plain = lines.join("\n");
    expect(lines).toHaveLength(rows);
    for (const text of shows) expect(plain).toContain(text);
    for (const text of hides) expect(plain).not.toContain(text);
    if (!("orchestratorPair" in props) && (shows as readonly string[]).includes("10")) {
      expect(lines[1]!.indexOf("10")).toBeGreaterThanOrEqual(0);
      expect(lines[1]!.indexOf("10")).toBeLessThan(lines[1]!.search(/Supergravity|Refactor header/));
    }
  });

  it.each([
    [
      "a branch",
      { kind: "git", cwd: "/r", toplevel: "/r", commonDir: "/r/.git", branch: "main", head: "abc1234" },
      "main",
    ],
    [
      "a detached HEAD shows its short commit",
      { kind: "git", cwd: "/r", toplevel: "/r", commonDir: "/r/.git", branch: null, head: "abc1234" },
      "abc1234",
    ],
    [
      "hidden marks are spelled out",
      { kind: "git", cwd: "/r", toplevel: "/r", commonDir: "/r/.git", branch: "ma\u202ein\u001b[2J", head: null },
      "ma\\u202ein",
    ],
    [
      "neither branch nor commit",
      { kind: "git", cwd: "/r", toplevel: "/r", commonDir: "/r/.git", branch: null, head: null },
      undefined,
    ],
    ["a folder outside Git", { kind: "folder", cwd: "/r" }, undefined],
    ["an unavailable checkout", { kind: "unavailable", cwd: "/r", reason: "failed" }, undefined],
    ["no lookup yet", undefined, undefined],
  ] as const)("refLabel: %s", (_name, checkout, label) => {
    expect(refLabel(checkout)).toBe(label);
  });

  it("computeFullHeaderRows adds a row for an error", () => {
    expect([
      computeFullHeaderRows(true, false),
      computeFullHeaderRows(true, true),
      computeFullHeaderRows(false, false),
      computeFullHeaderRows(false, true),
    ]).toEqual([5, 6, 5, 6]);
  });
});

const neonBigLine = stripAnsi(getModelBigArtLines("neon", "truecolor", 0)[1]!).trim();

describe("<Welcome />", () => {
  const pair = {
    plannerModelId: "gemini-4-neon",
    plannerEffort: "medium",
    builderModelId: "gemini-4-hydrogen",
    builderEffort: "medium",
  };
  it.each([
    ["70 cols: Big art", 70, 24, {}, [neonBigLine], []],
    ["69 cols: text wordmark", 69, 23, {}, ["Supergravity", "gemini-4-neon"], [neonBigLine]],
    ["69 cols: text wordmark centered on a half row", 69, 24, {}, ["Supergravity", "gemini-4-neon"], [neonBigLine]],
    [
      "orchestrator pair: Planner → Builder tiles",
      80,
      18,
      { orchestratorPair: pair, effort: "medium", workspaceName: "supergravity-cli" },
      ["Ne", "Neon", "━━▶", "H", "Hydrogen", "Orchestrator · Neon(med) → Hydrogen(med) · supergravity-cli"],
      [],
    ],
  ] as const)("%s", async (_name, width, height, extra, shows, hides) => {
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId={"orchestratorPair" in extra ? "orchestrator" : "gemini-4-neon"} colorMode="truecolor">
          <Box width={width} height={height}>
            <Welcome modelId="gemini-4-neon" columns={width} mascotState="idle" showMascot {...extra} />
          </Box>
        </ThemeProvider>,
      );
    });
    await vi.waitFor(() => {
      const plain = stripAnsi(inst.lastFrame() ?? "");
      for (const text of shows) expect(plain).toContain(text);
    });
    for (const text of hides) expect(stripAnsi(inst.lastFrame() ?? "")).not.toContain(text);
  });

  it("resolves spriteFits and shortcutsFit on frame 1 from budgetHeight, prefers measured height, and resizes across both thresholds", async () => {
    const budget = computeLayoutBudget({
      rows: 24,
      columns: 80,
      hasMessages: false,
      hasOverlay: false,
      hasError: false,
      mascotFitsWidth: true,
      pendingPermission: null,
      bannerRows: 0,
      headerScrollsWithChat: false,
      dockWantedRows: 2,
    });
    expect(budget.contentRows).toBe(24 - budget.headerRows - 3 - 1);
    expect(budget.contentRows - budget.dockMaxRows).toBe(budget.contentRows - 2);

    const frame1Both = stripAnsi(
      renderToString(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box width={80} height={16}>
            <Welcome modelId="gemini-4-neon" columns={80} budgetHeight={16} mascotState="idle" showMascot />
          </Box>
        </ThemeProvider>,
        { columns: 80 },
      ),
    );
    expect(frame1Both).toContain(neonBigLine);
    expect(frame1Both).toContain("/model");

    const frame1SpriteOnly = stripAnsi(
      renderToString(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box width={80} height={12}>
            <Welcome modelId="gemini-4-neon" columns={80} budgetHeight={12} mascotState="idle" showMascot />
          </Box>
        </ThemeProvider>,
        { columns: 80 },
      ),
    );
    expect(frame1SpriteOnly).toContain(neonBigLine);
    expect(frame1SpriteOnly).not.toContain("/model");

    const frame1ShortcutsOnly = stripAnsi(
      renderToString(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box width={80} height={6}>
            <Welcome modelId="gemini-4-neon" columns={80} budgetHeight={6} mascotState="idle" showMascot />
          </Box>
        </ThemeProvider>,
        { columns: 80 },
      ),
    );
    expect(frame1ShortcutsOnly).not.toContain(neonBigLine);
    expect(frame1ShortcutsOnly).toContain("/model");

    const view = (measuredHeight: number) => (
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <Box width={80} height={measuredHeight}>
          <Welcome modelId="gemini-4-neon" columns={80} budgetHeight={16} mascotState="idle" showMascot />
        </Box>
      </ThemeProvider>
    );
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(view(16));
    });
    await vi.waitFor(() => {
      const f = stripAnsi(inst.lastFrame() ?? "");
      expect(f).toContain(neonBigLine);
      expect(f).toContain("/model");
    });

    await act(async () => {
      inst.rerender(view(13));
    });
    await vi.waitFor(() => {
      const f = stripAnsi(inst.lastFrame() ?? "");
      expect(f).toContain(neonBigLine);
      expect(f).not.toContain("/model");
    });

    await act(async () => {
      inst.rerender(view(8));
    });
    await vi.waitFor(() => {
      const f = stripAnsi(inst.lastFrame() ?? "");
      expect(f).not.toContain(neonBigLine);
      expect(f).toContain("/model");
    });

    await act(async () => {
      inst.rerender(view(16));
    });
    await vi.waitFor(() => {
      const f = stripAnsi(inst.lastFrame() ?? "");
      expect(f).toContain(neonBigLine);
      expect(f).toContain("/model");
    });
  });
});

test("truncateCells truncates long strings to an exact cell width", () => {
  const out = truncateCells("word ".repeat(2_000), 40);
  expect(out.endsWith("…")).toBe(true);
  expect(stringWidth(out)).toBeLessThanOrEqual(40);
  expect(truncateCells("你好世界", 5)).toBe("你好…");
  expect(truncateCells("你好", 4)).toBe("你好");
});

test("wrapCells wraps text by terminal cell width including wide Unicode characters", () => {
  expect(wrapCells("hello world foo", 11)).toEqual(["hello world", "foo"]);
  expect(wrapCells("a 你好世界", 5)).toEqual(["a", "你好", "世界"]);
  expect(wrapCells("", 20)).toEqual([""]);
});

test("resolveModelSpec resolves fable, haiku, and gemini-4-argon consistently with zero catalog drift", () => {
  for (const id of ["claude-fable", "claude-haiku-4-5", "gemini-4-argon-high"]) {
    const spec = resolveModelSpec(id);
    expect(spec.family).not.toBe("unknown");
    expect(spec.accentHex).toMatch(/^#/);
    expect(spec.tileSymbol.length).toBeGreaterThan(0);
  }
});

test("PromptInput consumes pendingDraft once without overwriting non-empty input", async () => {
  const onConsumed = vi.fn();
  const baseProps = {
    disabled: false,
    isTurnRunning: false,
    availableCommands: [],
    columns: 80,
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onOpenSwitcher: vi.fn(),
    onPendingDraftConsumed: onConsumed,
  };
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(
      <ThemeProvider modelId="">
        <PromptInput {...baseProps} pendingDraft={{ id: 1, text: "restored draft" }} />
      </ThemeProvider>,
    );
  });
  expect(inst.lastFrame() ?? "").toContain("restored draft");
  expect(onConsumed).toHaveBeenCalledWith(1);

  await act(async () => {
    inst.rerender(
      <ThemeProvider modelId="">
        <PromptInput {...baseProps} pendingDraft={{ id: 2, text: "should not overwrite" }} />
      </ThemeProvider>,
    );
  });
  expect(inst.lastFrame() ?? "").toContain("restored draft");
  expect(inst.lastFrame() ?? "").not.toContain("should not overwrite");
  expect(onConsumed).not.toHaveBeenCalledWith(2);

  await act(async () => {
    inst.stdin.write("\u0015");
  });
  expect(inst.lastFrame() ?? "").toContain("should not overwrite");
  expect(onConsumed).toHaveBeenCalledWith(2);
});

test("streaming chunks do not re-render memoized PromptInput when active chrome props stay unchanged", async () => {
  const { server, store, client } = createConnectedClient();
  await client.start();
  const sessionId = await client.createSession(absPath("/workspace/app"));
  store.setActiveSession(sessionId);

  let promptRenders = 0;
  const noop = () => {};
  const EMPTY_COMMANDS: SessionState["availableCommands"] = [];

  const MemoizedPrompt = React.memo(function MemoizedPrompt(
    props: React.ComponentProps<typeof PromptInput>,
  ): React.JSX.Element {
    promptRenders += 1;
    return <PromptInput {...props} />;
  });

  function StreamingHarness(): React.JSX.Element {
    const subscribeActive = React.useCallback((listener: () => void) => store.subscribeActive(listener), []);
    const getSnapshot = React.useCallback(() => store.getActiveSession(), []);
    const activeSession = React.useSyncExternalStore(subscribeActive, getSnapshot, getSnapshot);
    const config = useLocalConfig({
      localConfigStore: undefined,
      quotaManager: undefined,
      setBannerError: noop,
    });
    const actions = useSessionActions({
      client,
      store,
      setBannerError: noop,
      closeOverlay: noop,
      updateConfig: config.updateConfig,
    });
    const isTurnRunning =
      activeSession !== null && (activeSession.status === "thinking" || activeSession.status === "working");

    return (
      <ThemeProvider modelId={activeSession?.modelId ?? ""} effort={activeSession?.thoughtLevel}>
        <MemoizedPrompt
          disabled={false}
          isTurnRunning={isTurnRunning}
          availableCommands={activeSession?.availableCommands ?? EMPTY_COMMANDS}
          columns={100}
          workspaceRoot="/workspace/app"
          fileIcons={config.localConfig.fileIcons}
          onSubmit={noop}
          onCancel={noop}
          onOpenSwitcher={noop}
          onCycleMode={actions.cycleMode}
        />
      </ThemeProvider>
    );
  }

  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(<StreamingHarness />);
  });
  try {
    await act(async () => {
      store.beginTurn(sessionId, "hi");
    });
    promptRenders = 0;

    for (let i = 0; i < 30; i += 1) {
      await act(async () => {
        store.applySessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk-${i} ` },
        });
      });
    }

    expect((PromptInput as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    expect(promptRenders).toBe(0);
  } finally {
    await act(async () => {
      inst.unmount();
    });
    await client.stop();
    expect(server.invariantErrors).toEqual([]);
  }
});

describe("supportsTruecolor", () => {
  it("recognizes WT_SESSION, iTerm.app, and COLORTERM while keeping Apple_Terminal on fallback", () => {
    expect(supportsTruecolor({ COLORTERM: "truecolor" })).toBe(true);
    expect(supportsTruecolor({ COLORTERM: "24bit" })).toBe(true);
    expect(supportsTruecolor({ WT_SESSION: "1" })).toBe(true);
    expect(supportsTruecolor({ TERM_PROGRAM: "iTerm.app" })).toBe(true);
    expect(supportsTruecolor({ TERM_PROGRAM: "Apple_Terminal" })).toBe(false);
    expect(supportsTruecolor({})).toBe(false);
  });
});

describe("Orchestrator footer status and live builders", () => {
  it("renders the Orch: summary in the Footer only when given, on one line even when narrow", () => {
    const orchStatus = {
      plannerLabel: "Neon(high)",
      builderLabel: "Hydrogen(med)",
      activeBuilders: 1,
      maxParallel: 3,
      cacheStatus: "warm" as const,
    };
    const footer = (columns: number, withOrch: boolean) =>
      plainFrame(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <Footer
            modeId="auto"
            availableModes={[{ id: "auto", name: "Auto" }]}
            contextUsage={{ used: 42_000, size: 1_000_000 }}
            launchAutoCompact={null}
            {...(withOrch ? { orchestratorStatus: orchStatus } : {})}
            columns={columns}
          />
        </ThemeProvider>,
      );
    const wide = footer(140, true);
    expect(wide).toContain("Orch: Neon(high) → Hydrogen(med) · 1/3 builders · cache: warm");
    expect(wide.trimEnd().split("\n")).toHaveLength(1);
    expect(footer(140, false)).not.toContain("Orch:");
    const narrow = footer(45, true);
    expect(narrow.trimEnd().split("\n")).toHaveLength(1);
    expect(narrow).toContain("Ctx:");
  });

  it.each([
    [0, false, "cold"],
    [-5, false, "cold"],
    [240, true, "cold"],
    [45, false, "45s left"],
    [59.2, false, "60s left"],
    [60, false, "1m left"],
    [130, false, "3m left"],
  ])("formatRemainingTtl(%d, cold=%s) is %s", (seconds, cold, label) => {
    expect(formatRemainingTtl(seconds, cold)).toBe(label);
  });

  it("renders live child Builders for working, waiting approval, warm idle and cold, and respects maxRows", () => {
    const liveBuilders = [
      {
        sessionId: "b-1",
        modelLabel: "Hydrogen",
        effort: "med",
        status: "working" as const,
        active: true,
        cold: false,
        remainingSeconds: 240,
      },
      {
        sessionId: "b-2",
        modelLabel: "Hydrogen",
        effort: "low",
        status: "waiting_approval" as const,
        active: true,
        cold: false,
        remainingSeconds: 180,
      },
      {
        sessionId: "b-3",
        modelLabel: "Neon",
        effort: "high",
        status: "idle" as const,
        active: false,
        cold: false,
        remainingSeconds: 130,
      },
      {
        sessionId: "b-4",
        modelLabel: "Hydrogen",
        status: "idle" as const,
        active: false,
        cold: true,
        remainingSeconds: 0,
      },
    ];
    const strip = (maxRows: number) =>
      plainFrame(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <SubagentStrip liveBuilders={liveBuilders} maxRows={maxRows} />
        </ThemeProvider>,
      );
    const full = strip(6);
    for (const text of [
      "◇ Builder · Hydrogen(med) · working",
      "▲ Builder · Hydrogen(low) · waiting approval",
      "● Builder · Neon(high) · 3m left",
      "● Builder · Hydrogen · cold",
    ]) {
      expect(full).toContain(text);
    }
    const capped = strip(2).trimEnd().split("\n");
    expect(capped).toHaveLength(2);
    expect(capped[1]).toContain("+3 more builders");
  });

  it("renders queued and starting background Builder tasks with sanitized previews and respects maxRows", async () => {
    const backgroundTasks: BackgroundTaskSummary[] = [
      {
        taskId: tid("task-1-aaaa"),
        parentSessionId: plannerSid("p-1"),
        status: "running",
        taskPreview: "Edit\x1b[31m auth.ts\nnow",
        childSessionId: builderSid("b-1"),
        createdAt: 1000,
        startedAt: 1001,
      },
      {
        taskId: tid("task-2-bbbb"),
        parentSessionId: plannerSid("p-1"),
        status: "queued",
        taskPreview: "Run\x1b[32m tests\r\nin repo",
        createdAt: 1002,
      },
      {
        taskId: tid("task-3-cccc"),
        parentSessionId: plannerSid("p-1"),
        status: "running",
        taskPreview: "Starting\x1b]0;bad\x07 builder",
        createdAt: 1003,
      },
      {
        taskId: tid("task-4-dddd"),
        parentSessionId: plannerSid("p-1"),
        status: "completed",
        taskPreview: "Finished work",
        createdAt: 900,
        completedAt: 950,
      },
    ];
    const liveBuilders = [
      {
        sessionId: "b-1",
        modelLabel: "Hydrogen",
        effort: "med",
        status: "working" as const,
        active: true,
        cold: false,
        remainingSeconds: 240,
        taskPreview: "Edit auth.ts now",
      },
    ];
    const sess = dockSession({ backgroundTasks });
    expect(activityDockRows(sess, liveBuilders)).toBe(3);

    const full = await frameOf(<ActivityDock session={sess} liveBuilders={liveBuilders} maxRows={6} />);
    expect(full).toContain("◇ Builder · Hydrogen(med) · working · Edit auth.ts now");
    expect(full).toContain("◷ Builder · queued · Run tests in repo");
    expect(full).toContain("◇ Builder · starting · Starting builder");
    expect(full).not.toContain("Finished work");
    expect(full).not.toContain("\x1b[31m");

    const oneLine = await frameOf(<ActivityDock session={sess} liveBuilders={liveBuilders} maxRows={1} />);
    expect(oneLine.split("\n")).toHaveLength(1);
    expect(oneLine).toContain("builder");
    expect(oneLine).toContain("queued");
  });

  it("shows Esc to cancel builders in Footer while Planner is idle with active background tasks", () => {
    const out = plainFrame(
      <ThemeProvider modelId="gemini-4-neon" effort="high">
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={null}
          isTurnRunning={false}
          hasActiveBackgroundTasks={true}
          launchAutoCompact={null}
          columns={90}
        />
      </ThemeProvider>,
    );
    expect(out).toContain("Esc to cancel builders");
    expect(out).not.toContain("? for shortcuts");
  });

  it("formats sanitized and bounded background task completion notices for every terminal status", () => {
    const longPreview = "x".repeat(200);
    const longError = "e".repeat(250);
    const completed = formatBackgroundTaskNotice({
      taskId: tid("task-1-abcd"),
      parentSessionId: plannerSid("p-1"),
      status: "completed",
      taskPreview: `\x1b[31m${longPreview}\nline2`,
      createdAt: 1,
      completedAt: 2,
    });
    expect(completed.tone).toBeUndefined();
    expect(completed.text).toContain("task-1-abcd");
    expect(completed.text).toContain("completed");
    expect(completed.text).not.toContain("\x1b");
    expect(completed.text).not.toContain("\n");
    expect(completed.text.length).toBeLessThan(200);

    const failed = formatBackgroundTaskNotice({
      taskId: tid("task-2-efgh"),
      parentSessionId: plannerSid("p-1"),
      status: "error",
      taskPreview: "Build step",
      error: `\x1b[31m${longError}\r\nmore`,
      createdAt: 1,
      completedAt: 2,
    });
    expect(failed.tone).toBe("error");
    expect(failed.text).toContain("failed");
    expect(failed.text).not.toContain("\x1b");
    expect(failed.text).not.toContain("\n");
    expect(failed.text.length).toBeLessThan(260);

    const escalated = formatBackgroundTaskNotice({
      taskId: tid("task-3-ijkl"),
      parentSessionId: plannerSid("p-1"),
      status: "escalated",
      taskPreview: "Fix lint",
      error: "repeated failure",
      createdAt: 1,
      completedAt: 2,
    });
    expect(escalated.tone).toBe("error");
    expect(escalated.text).toContain("escalated");
    expect(escalated.text).toContain("repeated failure");

    const cancelled = formatBackgroundTaskNotice({
      taskId: tid("task-4-mnop"),
      parentSessionId: plannerSid("p-1"),
      status: "cancelled",
      taskPreview: "Audit files",
      createdAt: 1,
      completedAt: 2,
    });
    expect(cancelled.tone).toBeUndefined();
    expect(cancelled.text).toContain("cancelled");
    expect(cancelled.text).toContain("Audit files");
  });

  it("falls back to orchestrator planner model and effort in newSessionDefaultsFromConfig when orchestrator is enabled", () => {
    const orch = (enabled: boolean, over = {}) => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, enabled, ...over });
    const planner = { planner: { model: "gemini-4-carbon", effort: "high" as const } };
    expect(
      newSessionDefaultsFromConfig({
        defaultMode: "plan",
        orchestrator: orch(true, { ...planner, builder: { model: "gemini-4-hydrogen", effort: "low" } }),
      }),
    ).toEqual({ modelId: "gemini-4-carbon", effort: "high", modeId: "plan" });
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultEffort: "medium",
        defaultMode: "plan",
        orchestrator: orch(true, planner),
      }),
    ).toEqual({ modelId: "gemini-4-neon", effort: "medium", modeId: "plan" });
    expect(newSessionDefaultsFromConfig({ defaultMode: "plan", orchestrator: orch(false, planner) })).toEqual({
      modeId: "plan",
    });
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultEffort: "medium",
        defaultRole: "planner",
        defaultMode: "plan",
        orchestrator: orch(true),
      }),
    ).toEqual({ modelId: "gemini-4-neon", effort: "medium", role: "planner", modeId: "plan" });
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultRole: "planner",
        defaultMode: "plan",
        orchestrator: orch(false),
      }),
    ).toEqual({ modelId: "gemini-4-neon", modeId: "plan" });
  });

  it("buildOrchestratorFooterStatus is only for planners and prefers the live model and effort over the config", () => {
    const config = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "high" as const },
      builder: { model: "gemini-4-hydrogen", effort: "medium" as const },
      maxParallel: 3,
    };
    const store = new SessionStore();
    store.upsertSession(
      createSessionState(sid("s-plain"), absPath("/repo"), {
        modelId: "gemini-4-neon",
        thoughtLevel: "medium",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      }),
    );
    const status = () =>
      buildOrchestratorFooterStatus({
        config,
        activeSession: store.getSession(sid("s-plain"))!,
        orchestrator: undefined,
      });
    expect(status()).toBeUndefined();
    store.setSessionRole(sid("s-plain"), "planner");
    const cold = {
      builderLabel: "Hydrogen(med)",
      activeBuilders: 0,
      maxParallel: 3,
      cacheStatus: "cold",
      readiness: "not-attached",
    };
    expect(status()).toEqual({ plannerLabel: "Neon(med)", ...cold });
    store.applyConfig(sid("s-plain"), { modelId: "gemini-4-carbon", thoughtLevel: "low" });
    expect(status()).toEqual({ plannerLabel: "Carbon(low)", ...cold });
  });

  it("CustomOrchestratorBigArt falls back to compact small tiles under 29 cols and OR under 13 cols", () => {
    const pair = {
      plannerModelId: "gemini-4-neon",
      plannerEffort: "medium",
      builderModelId: "gemini-4-hydrogen",
      builderEffort: "medium",
    };
    const art = (columns: number) =>
      plainFrame(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <ModelArt modelId="gemini-4-neon" orchestratorPair={pair} state="idle" size="big" columns={columns} />
        </ThemeProvider>,
      );
    const narrow = art(24);
    for (const text of ["Ne", "→", "H"]) expect(narrow).toContain(text);
    expect(narrow).not.toContain("━━▶");
    expect(narrow.split("\n").length).toBeLessThanOrEqual(2);
    expect(art(10).trim()).toBe("OR");
  });
});

function layoutSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("s-1"),
    cwd: absPath("/workspace/app"),
    title: "Long chat session",
    status: "done",
    modelId: "gemini-2.5-pro",
    availableModels: [{ modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: { inputTokens: 1200, outputTokens: 340 },
    contextUsage: { used: 10000, size: 100000 },
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

function layoutClient(): AcpClientLike {
  return {
    createSession: vi.fn(async () => sid("s-new")),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => sid("s-fork")),
    addDirectory: vi.fn(async () => {}),
  };
}

const mountedApps: RenderedTty[] = [];

async function mountLayoutApp(
  columns: number,
  rows: number,
  session: Partial<SessionState> = {},
  props: Partial<AppProps> = {},
): Promise<RenderedTty> {
  const store = new SessionStore({ badgeThrottleMs: 0 });
  store.upsertSession(layoutSession(session));
  store.setActiveSession(sid("s-1"));
  const tty = await renderTty(
    React.createElement(App, {
      store,
      client: layoutClient(),
      workspaceRoot: wsRoot("/workspace/app"),
      ...props,
    }),
    { columns, rows },
  );
  mountedApps.push(tty);
  await waitForFrame(tty.getLastFrame, (frame) => frame.includes("Ctx"));
  return tty;
}

async function typeUntil(tty: RenderedTty, keys: string, done: (frame: string) => boolean): Promise<string> {
  await act(async () => {
    tty.stdin.write(keys);
  });
  return waitForFrame(tty.getLastFrame, done);
}

describe("<Welcome /> ModelArt width fallbacks", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders Big art from 70 cols and only the text wordmark at 50 cols", async () => {
    let big!: ReturnType<typeof render>;
    await act(async () => {
      big = render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box width={70} height={24}>
            <Welcome modelId="gemini-4-neon" columns={70} mascotState="idle" showMascot={true} />
          </Box>
        </ThemeProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(stripAnsi(big.lastFrame() ?? "")).toContain(neonBigLine);
    });

    let normal!: ReturnType<typeof render>;
    await act(async () => {
      normal = render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box width={50} height={8}>
            <Welcome modelId="gemini-4-neon" columns={50} mascotState="idle" showMascot={true} />
          </Box>
        </ThemeProvider>,
      );
    });
    await vi.waitFor(() => {
      expect(normal.lastFrame() ?? "").toContain("gemini-4-neon");
    });
    expect(normal.lastFrame() ?? "").not.toMatch(/\b10\b/);
    expect(stripAnsi(normal.lastFrame() ?? "")).not.toContain(neonBigLine);
  });
});

describe("header modes keep the prompt and footer on screen", () => {
  function expectPromptAndFooter(frame: string, rows: number): string[] {
    const lines = frame.replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(rows);
    expect(lines.at(-1)).toContain("Ctx");
    expect(lines.some((line) => line.includes("> "))).toBe(true);
    return lines;
  }

  for (const [columns, rows] of [
    [100, 5],
    [100, 7],
    [40, 8],
  ] as const) {
    for (const withMessages of [false, true]) {
      it(`shows the prompt and footer at ${columns}x${rows} ${withMessages ? "in a chat" : "on the welcome screen"}`, async () => {
        const tty = await mountLayoutApp(columns, rows, withMessages ? { entries: makeLongEntries(6) } : {});
        expectPromptAndFooter(tty.getLastFrame(), rows);
      });
    }
  }

  it("keeps a one-line banner when the boxed banner does not fit", async () => {
    for (const rows of [6, 9]) {
      const tty = await mountLayoutApp(60, rows, {}, { startupWarning: "agy 0.1 is older than supported" });
      const lines = expectPromptAndFooter(tty.getLastFrame(), rows);
      expect(lines.some((line) => line.includes("agy 0.1"))).toBe(true);
    }
  });

  it("shows a too-small notice and the footer below 5 rows", async () => {
    const tty = await mountLayoutApp(100, 4);
    const lines = tty.getLastFrame().replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.join("\n")).toMatch(/too small/i);
    expect(lines.at(-1)).toContain("Ctx");
  });

  it("keeps the header and footer still under an open slash menu at 60x20", async () => {
    const tty = await mountLayoutApp(60, 20, {
      entries: makeLongEntries(6),
      availableCommands: Array.from({ length: 30 }, (_, i) => ({
        name: `cmd${i}`,
        description: `Command ${i}`,
      })),
    });
    const before = tty.getLastFrame().split("\n");
    const frame = await typeUntil(tty, "/", (f) => f.includes("/model"));
    const lines = expectPromptAndFooter(frame, 20);
    expect(lines.slice(0, 3)).toEqual(before.slice(0, 3));
  });

  it("keeps the footer and mode visible under a permission modal at 60x20", async () => {
    const tty = await mountLayoutApp(60, 20, {
      status: "waiting_approval",
      entries: makeLongEntries(4),
      pendingPermission: {
        sessionId: "s-1",
        toolCallId: "p-1",
        title: "Run the build",
        rawInput: { command: Array.from({ length: 12 }, (_, i) => `step ${i}`).join("\n") },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      } as SessionState["pendingPermission"],
    });
    const lines = expectPromptAndFooter(tty.getLastFrame(), 20);
    expect(lines.at(-1)).toContain("default");
    expect(lines.join("\n")).toContain("Allow once");
  });
});

describe("the layout budget follows the measured prompt height", () => {
  for (const rows of [24, 14, 12])
    for (const withMessages of [false, true])
      it(`keeps a 6-line draft and the footer inside 80x${rows} ${withMessages ? "in a chat" : "on the welcome screen"}`, async () => {
        const tty = await mountLayoutApp(80, rows, {
          entries: withMessages ? makeLongEntries(8) : [],
        });
        const frame = await typeUntil(tty, "\u001b[200~one\ntwo\nthree\nfour\nfive\nsix\u001b[201~", (f) =>
          f.includes("six"),
        );
        const lines = frame.replace(/\n$/, "").split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows);
        expect(lines.at(-1)).toContain("Ctx");
      });
});

describe("banner height", () => {
  it("clamps a long startup warning to three lines and labels it a warning", async () => {
    const warning = Array.from({ length: 40 }, (_, i) => `warning-word-${i}`).join(" ");
    const tty = await mountLayoutApp(60, 16, { entries: makeLongEntries(6) }, { startupWarning: warning });
    const lines = tty.getLastFrame().replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(16);
    expect(lines.at(-1)).toContain("Ctx");
    const bannerLines = lines.filter((line) => line.includes("warning-word"));
    expect(bannerLines).toHaveLength(3);
    expect(bannerLines.at(-1)).toContain("…");
    expect(lines.join("\n")).not.toContain("Error:");
  });

  it("dismisses a lingering banner on Esc only when the prompt is idle and empty, in both session and no-session layouts", async () => {
    const tty = await mountLayoutApp(80, 20, { entries: [] }, { startupWarning: "Lingering banner notice" });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Lingering banner notice"));

    await typeUntil(tty, "/mo", (f) => f.includes("> /mo") && f.includes("▎ /model"));
    await pressEsc(tty.stdin);
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("▎ /model"));
    expect(tty.getLastFrame()).toContain("Lingering banner notice");

    await act(async () => {
      tty.stdin.write("\u001b[1;2D");
    });
    await pressEsc(tty.stdin);
    await flushMicrotasks();
    expect(tty.getLastFrame()).toContain("Lingering banner notice");

    await pressEsc(tty.stdin);
    await flushMicrotasks();
    expect(tty.getLastFrame()).toContain("Lingering banner notice");

    await act(async () => {
      tty.stdin.write("\u0005");
    });
    await act(async () => {
      tty.stdin.write("\u0015");
    });
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("> /mo") && !f.includes("> o"));

    await pressEsc(tty.stdin);
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("Lingering banner notice"));

    const runningClient = layoutClient();
    const runningTty = await mountLayoutApp(
      80,
      20,
      { status: "thinking", activeTurn: assistantEntry({ id: "turn-1", text: "" }), entries: [] },
      { startupWarning: "Running turn banner", client: runningClient },
    );
    await waitForFrame(runningTty.getLastFrame, (f) => f.includes("Running turn banner"));
    await pressEsc(runningTty.stdin);
    await waitForFrame(runningTty.getLastFrame, (f) => f.includes("Interrupting…"));
    expect(runningClient.cancelTurn).toHaveBeenCalledTimes(1);

    const store = new SessionStore({ badgeThrottleMs: 0 });
    const noSessionTty = await renderTty(
      React.createElement(App, {
        store,
        client: layoutClient(),
        workspaceRoot: wsRoot("/workspace/app"),
        startupWarning: "Sessionless banner",
      }),
      { columns: 80, rows: 16 },
    );
    mountedApps.push(noSessionTty);
    await waitForFrame(noSessionTty.getLastFrame, (f) => f.includes("Sessionless banner"));
    await typeUntil(noSessionTty, "hi", (f) => f.includes("> hi"));
    await pressEsc(noSessionTty.stdin);
    await flushMicrotasks();
    expect(noSessionTty.getLastFrame()).toContain("Sessionless banner");
    await act(async () => {
      noSessionTty.stdin.write("\u0015");
    });
    await waitForFrame(noSessionTty.getLastFrame, (f) => !f.includes("> hi"));
    await pressEsc(noSessionTty.stdin);
    await waitForFrame(noSessionTty.getLastFrame, (f) => !f.includes("Sessionless banner"));
  });
});

describe("transcript scrolling under an overlay", () => {
  it("ignores PgUp and the wheel while /context is open", async () => {
    const tty = await mountLayoutApp(80, 40, { entries: makeLongEntries(40) });
    await typeUntil(tty, "/context", (f) => f.includes("/context"));
    const before = await typeUntil(tty, "\r", (f) => f.includes("Message line 40") && !f.includes("> /context"));
    expect(before).toContain("Message line 40");
    await act(async () => {
      tty.stdin.write("\u001b[5~");
      tty.stdin.write("\u001b[<64;10;5M\u001b[<64;10;5M\u001b[<64;10;5M");
    });
    await flushMicrotasks();
    expect(tty.getLastFrame()).toContain("Message line 40");
  });

  it("ignores PgUp and the wheel while a permission modal is open or the terminal is too small", async () => {
    const tty = await mountLayoutApp(80, 40, {
      status: "waiting_approval",
      entries: makeLongEntries(40),
      pendingPermission: perm("s-1", "p-1"),
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Message line 40") && f.includes("Allow once"));
    await act(async () => {
      tty.stdin.write("\u001b[5~");
      tty.stdin.write("\u001b[<64;10;5M\u001b[<64;10;5M\u001b[<64;10;5M");
    });
    await flushMicrotasks();
    expect(tty.getLastFrame()).toContain("Message line 40");

    await tty.resize(80, 4);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Terminal too small"));
    await act(async () => {
      tty.stdin.write("\u001b[5~");
      tty.stdin.write("\u001b[<64;10;5M\u001b[<64;10;5M\u001b[<64;10;5M");
    });
    await flushMicrotasks();
    await tty.resize(80, 40);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Message line 40") && f.includes("Allow once"));
  });

  it("currently keeps PgUp and wheel active while ask_question or search is open", async () => {
    const askEntry = assistantEntry({
      id: "ask-entry",
      toolCalls: [
        {
          toolCallId: "tc-ask",
          name: "ask_question",
          title: "Ask",
          status: "pending",
          locations: [],
          questions: [{ question: "Pick one?", options: ["Alpha", "Beta"] }],
        },
      ],
    });
    const askTty = await mountLayoutApp(80, 40, {
      status: "waiting_input",
      entries: [...makeLongEntries(40), askEntry],
    });
    await waitForFrame(askTty.getLastFrame, (f) => f.includes("Message line 40") && f.includes("Pick one?"));
    await act(async () => {
      askTty.stdin.write("\u001b[5~");
    });
    await waitForFrame(askTty.getLastFrame, (f) => !f.includes("Message line 40"));

    const searchTty = await mountLayoutApp(80, 40, { entries: makeLongEntries(40) });
    await typeUntil(searchTty, "\x14", (f) => f.includes("Find:"));
    await waitForFrame(searchTty.getLastFrame, (f) => f.includes("Message line 40"));
    await act(async () => {
      searchTty.stdin.write("\u001b[5~");
    });
    await waitForFrame(searchTty.getLastFrame, (f) => !f.includes("Message line 40"));
  });
});

describe("token counts", () => {
  const compactUnit = /^(\d{1,3}|\d{1,2}(\.\d)?k|\d{3}k|\d+\.\dM)$/;

  it("never shows a four-digit k, an uppercase K or NaN", () => {
    for (const n of [0, 999, 1_200, 99_999, 262_400, 999_600, 1_048_576, 2_000_000]) {
      expect(formatTokenCount(n)).toMatch(compactUnit);
      expect(formatModelWindow(n)).toMatch(compactUnit);
    }
    expect(formatTokenCount(Number.NaN)).not.toContain("NaN");
    expect(formatModelWindow(999_600)).toBe(formatModelWindow(1_000_000));
  });

  it("labels the default auto-compact threshold in the same units as the window", () => {
    const line = formatAutoCompactLine(75, resolveAutoCompactWindow(1_048_576, null), 1_048_576);
    expect(line).toContain(`(${formatModelWindow(400_000)})`);
    expect(line).not.toMatch(/\dK/);
  });
});

describe("background attention bell", () => {
  it("never writes control characters from a session title to the terminal", async () => {
    const writes: string[] = [];
    const isTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const session = {
      ...createSessionState(sid("bg"), absPath("/workspace/app")),
      title: "evil\x1b]0;pwned\x07\x1b[2Jtitle",
    };
    function Probe() {
      useAttention(store, true, false);
      return null;
    }
    try {
      store.upsertSession({ ...session, status: "working" });
      const inst = render(<Probe />);
      await act(async () => {
        const notified = new Promise<void>((resolve) => {
          const off = store.subscribeBadges(() => {
            off();
            resolve();
          });
        });
        store.upsertSession({ ...session, status: "waiting_approval" });
        await notified;
      });
      inst.unmount();
      const alerts = writes.filter((w) => w.includes("]9;"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("title");
      expect(alerts[0]).toMatch(/^\x07\x1b\]9;[^\x00-\x1f]*\x07$/);
    } finally {
      store.dispose();
      Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
      vi.restoreAllMocks();
    }
  });

  it("rings from the store listener even when attention counts stay equal without re-rendering the consumer", async () => {
    const writes: string[] = [];
    const isTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    vi.useFakeTimers();
    const store = new SessionStore({ badgeThrottleMs: 0 });
    const active = sid("att-active");
    const bg1 = sid("att-bg-1");
    const bg2 = sid("att-bg-2");
    store.upsertSession({ ...createSessionState(active, absPath("/workspace/a")), status: "working" });
    store.upsertSession({
      ...createSessionState(bg1, absPath("/workspace/a")),
      title: "First bg",
      status: "waiting_approval",
    });
    store.upsertSession({
      ...createSessionState(bg2, absPath("/workspace/a")),
      title: "Second bg",
      status: "working",
    });
    store.setActiveSession(active);

    let renders = 0;
    let latest: ReturnType<typeof useAttention> | null = null;
    function Probe() {
      renders += 1;
      latest = useAttention(store, true, false);
      return null;
    }

    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(<Probe />);
      });
      expect(latest).toEqual({ needsApproval: 1, needsInput: 0 });
      writes.length = 0;
      const rendersBefore = renders;

      vi.setSystemTime(new Date("2026-01-01T00:00:10Z"));
      await act(async () => {
        store.upsertSession({ ...store.getSession(bg1)!, status: "idle" });
        store.upsertSession({ ...store.getSession(bg2)!, status: "waiting_approval" });
        await vi.advanceTimersByTimeAsync(0);
      });
      await flushMicrotasks();

      const alerts = writes.filter((w) => w.includes("]9;"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("Second bg needs approval");
      expect(latest).toEqual({ needsApproval: 1, needsInput: 0 });
      expect(renders).toBe(rendersBefore);

      await act(async () => {
        inst.unmount();
      });
    } finally {
      vi.useRealTimers();
      store.dispose();
      Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
      vi.restoreAllMocks();
    }
  });
});

describe("header status glyphs", () => {
  it("marks an interrupted session differently from an idle one", async () => {
    const statusCell = async (status: SessionState["status"]) => {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          <ThemeProvider modelId="gemini-2.5-pro">
            <Header session={layoutSession({ status })} mode="line" columns={80} />
          </ThemeProvider>,
        );
      });
      const frame = stripVTControlCharacters(inst.lastFrame() ?? "").trim();
      return frame.split(/\s+/).at(-2);
    };
    expect(await statusCell("interrupted")).not.toBe(await statusCell("idle"));
  });

  it("right-aligns the status in the one-line header", async () => {
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId="gemini-2.5-pro">
          <Box width={80} flexDirection="column">
            <Header session={layoutSession()} mode="line" columns={80} />
          </Box>
        </ThemeProvider>,
      );
    });
    const line = stripVTControlCharacters(inst.lastFrame() ?? "").trimEnd();
    expect(line.length).toBeGreaterThan(70);
    expect(line.endsWith("Done")).toBe(true);
  });
});

describe("Ctrl+L redraw", () => {
  it("clears the screen and repaints the whole frame, keeping the draft", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(layoutSession({ entries: makeLongEntries(4) }));
    store.setActiveSession(sid("s-1"));
    const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
    let written = "";
    stdout.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });
    const inst = inkRender(
      React.createElement(App, { store, client: layoutClient(), workspaceRoot: wsRoot("/workspace/app") }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
        exitOnCtrlC: false,
        interactive: true,
      },
    );
    await vi.waitFor(() => expect(written).toContain("Ctx"));
    await act(async () => {
      stdin.write("draft kept");
    });
    await vi.waitFor(() => expect(written).toContain("draft kept"));
    written = "";
    await act(async () => {
      stdin.write("\u000c");
    });
    try {
      await vi.waitFor(() => {
        const clear = written.indexOf("\u001b[2J");
        expect(clear).toBeGreaterThanOrEqual(0);
        const repaint = written.slice(clear);
        expect(repaint).toContain("Message line 4");
        expect(repaint).toContain("draft kept");
        expect(repaint).toContain("Ctx");
      });
    } finally {
      inst.unmount();
    }
    expect(written).not.toContain("draft keptl");
  });

  it("clears and repaints while /context is open and handles Ctrl+Z globally on Windows", async () => {
    await withPlatform("win32", async () => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      store.upsertSession(layoutSession({ entries: makeLongEntries(4) }));
      store.setActiveSession(sid("s-1"));
      const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
      let written = "";
      stdout.on("data", (chunk: Buffer) => {
        written += chunk.toString();
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });
      const inst = inkRender(
        React.createElement(App, { store, client: layoutClient(), workspaceRoot: wsRoot("/workspace/app") }),
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stdin: stdin as unknown as NodeJS.ReadStream,
          patchConsole: false,
          exitOnCtrlC: false,
          interactive: true,
        },
      );
      try {
        await vi.waitFor(() => expect(written).toContain("Ctx"));
        await act(async () => {
          stdin.write("/context\r");
        });
        await vi.waitFor(() => expect(written).toContain("Context usage"));
        written = "";
        await act(async () => {
          stdin.write("\u000c");
        });
        await vi.waitFor(() => {
          const clear = written.indexOf("\u001b[2J");
          expect(clear).toBeGreaterThanOrEqual(0);
          expect(written.slice(clear)).toContain("Context usage");
        });
        await act(async () => {
          stdin.write("\u001a");
        });
        await vi.waitFor(() => expect(written).toContain("Suspend isn't available on Windows"));
        expect(written).toContain("Context usage");
      } finally {
        inst.unmount();
      }
    });
  });
});

describe("Ctrl+C exit notice", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("warns that queued prompts will be lost", async () => {
    function Probe(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: 1000,
        overlayOpen: false,
        askOpen: false,
        queuedPromptCount: 2,
        promptRef: { current: null },
        askRef: { current: null },
      });
      return <Text>{exitNotice ?? "no notice"}</Text>;
    }
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<Probe />);
    });
    await act(async () => {
      inst.stdin.write("\u0003");
    });
    expect(inst.lastFrame()).toContain("2 queued");
  });

  it("arms exit directly without clearing the draft when an overlay is open", async () => {
    const clear = vi.fn(() => true);
    const copySelection = vi.fn(() => false);
    function Probe(): React.JSX.Element {
      const { exitNotice } = useCtrlCExit({
        exitWindowMs: 1000,
        overlayOpen: true,
        askOpen: false,
        promptRef: { current: { clear, copySelection } as never },
        askRef: { current: null },
      });
      return <Text>{exitNotice ?? "no notice"}</Text>;
    }
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<Probe />);
    });
    await act(async () => {
      inst.stdin.write("\u0003");
    });
    expect(inst.lastFrame()).toContain("Press Ctrl+C again to exit");
    expect(copySelection).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });
});

describe("welcome and header identity", () => {
  it("names the model once on the welcome screen", async () => {
    const frame = (await mountLayoutApp(80, 24)).getLastFrame();
    expect(frame.split("Gemini 2.5 Pro").length - 1).toBe(1);
  });

  it("gives a narrow header's title the brand's room", async () => {
    const frame = (await mountLayoutApp(40, 12, { entries: makeLongEntries(4) })).getLastFrame();
    expect(frame).toContain("Long chat session");
    expect(frame).not.toContain("Supergravity");
  });
});

describe("mascot under NO_COLOR and narrow widths", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  const session = () => {
    const s = createSessionState(sid("s1"), absPath("/workspace/app"));
    s.title = "Refactor header";
    s.modelId = "gemini-4-neon";
    s.availableModels = [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }];
    return s;
  };

  for (const mode of ["full", "compact"] as const) {
    it(`drops the ${mode} header tile under NO_COLOR`, async () => {
      const frame = async (colorMode: "none" | "truecolor") => {
        let inst!: ReturnType<typeof render>;
        await act(async () => {
          inst = render(
            <ThemeProvider modelId="gemini-4-neon" colorMode={colorMode}>
              <Header session={session()} mode={mode} showMascot columns={100} />
            </ThemeProvider>,
          );
        });
        return stripVTControlCharacters(inst.lastFrame() ?? "");
      };
      expect(await frame("truecolor")).toMatch(/\b10\b/);
      const plain = await frame("none");
      expect(plain).not.toMatch(/\b10\b/);
      expect(plain).toContain("Refactor header");
    });
  }

  it("shows the text wordmark instead of block art on a narrow welcome screen", async () => {
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
          <Box height={30} width={64}>
            <Welcome modelId="gemini-4-neon" columns={64} mascotState="idle" showMascot />
          </Box>
        </ThemeProvider>,
      );
    });
    const plain = stripVTControlCharacters(
      await waitForFrame(
        () => inst.lastFrame() ?? "",
        (f) => f.includes("gemini-4-neon"),
      ),
    );
    expect(plain).not.toContain("█");
  });
});

describe("the slash menu stays inside short terminals", () => {
  const commands = Array.from({ length: 30 }, (_, i) => ({
    name: `cmd${i}`,
    description: `Command ${i}`,
  }));

  for (const rows of [7, 9, 12, 14]) {
    for (const withBanner of [false, true]) {
      it(`keeps the frame, header${withBanner ? " and banner" : ""} still with / typed at 60x${rows}`, async () => {
        const tty = await mountLayoutApp(
          60,
          rows,
          { entries: makeLongEntries(6), availableCommands: commands },
          withBanner ? { startupWarning: "agy 0.1 is older than supported" } : {},
        );
        const before = tty.getLastFrame().replace(/\n$/, "").split("\n");
        const frame = await typeUntil(tty, "/", (f) => f.split("\n").some((line) => line.includes("> /")));
        const lines = frame.replace(/\n$/, "").split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows);
        expect(lines.at(-1)).toContain("Ctx");
        expect(lines.some((line) => line.includes("> /"))).toBe(true);
        expect(lines[0]).toBe(before[0]);
        const bannerAt = (frameLines: string[]) => frameLines.findIndex((line) => line.includes("agy 0.1"));
        expect(bannerAt(lines)).toBe(bannerAt(before));
        if (withBanner) expect(bannerAt(lines)).toBeGreaterThan(0);
      });
    }
  }
});

describe("the permission modal in the app", () => {
  function editPermission(): SessionState["pendingPermission"] {
    const oldText = Array.from({ length: 12 }, (_, i) => `const value${i} = ${i};`).join("\n");
    const newText = Array.from({ length: 12 }, (_, i) => `const value${i} = ${i * 2};`).join("\n");
    return {
      sessionId: "s-1",
      toolCallId: "p-edit",
      title: "Edit src/index.ts",
      name: "edit_file",
      rawInput: {
        TargetFile: "/workspace/app/src/index.ts",
        Instruction: "double every value",
        CodeContent: newText,
      },
      content: [{ kind: "diff", path: "/workspace/app/src/index.ts", oldText, newText }],
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    } as SessionState["pendingPermission"];
  }

  for (const withMessages of [false, true]) {
    it(`shows six detail rows of a typical edit at 80x24 ${withMessages ? "in a chat" : "on the welcome screen"}`, async () => {
      const tty = await mountLayoutApp(80, 24, {
        status: "waiting_approval",
        entries: withMessages ? makeLongEntries(8) : [],
        pendingPermission: editPermission(),
      });
      const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Allow once"));
      const lines = frame.replace(/\n$/, "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(24);
      expect(lines.at(-1)).toContain("Ctx");
      expect(frame).toContain("Diff: src/index.ts");
      expect(lines.filter((line) => /const value\d+ = /.test(line)).length).toBeGreaterThanOrEqual(5);
      expect(frame).not.toContain("/workspace/app/src");
    });
  }
});

describe("the ask_question picker in the app", () => {
  function askEntries(): TranscriptEntry[] {
    const questions = [
      {
        question:
          "Which package manager should the project use for the workspace, given that the lockfile and the CI cache both depend on it?",
        options: Array.from({ length: 10 }, (_, i) => `Option ${i + 1}`),
      },
    ];
    return [
      ...makeLongEntries(4),
      assistantEntry({
        id: "e-ask",
        text: "",
        toolCalls: [
          {
            toolCallId: "ask-1",
            name: "ask_question",
            title: "ask_question",
            status: "pending",
            questions,
            rawInput: { questions },
            locations: [],
          },
        ],
      }),
    ];
  }

  for (const rows of [12, 16]) {
    it(`fits a ten-option question inside 60x${rows}`, async () => {
      const tty = await mountLayoutApp(60, rows, {
        status: "waiting_input",
        entries: askEntries(),
      });
      const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Option 1"));
      const lines = frame.replace(/\n$/, "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(lines.at(-1)).toContain("Ctx");
      expect(lines.some((line) => line.includes("> "))).toBe(true);
      expect(lines.some((line) => line.includes("Option 1"))).toBe(true);
    });
  }
});

describe("the copy notice in the app", () => {
  for (const osc52Only of [false, true]) {
    it(`${osc52Only ? "names" : "does not name"} OSC 52 after copying from the /copy picker`, async () => {
      const writeClipboardText = vi.fn(async () => osc52Only);
      const tty = await mountLayoutApp(
        80,
        24,
        {
          entries: [...makeLongEntries(2), assistantEntry({ id: "e-code", text: "Run this:\n```sh\nnpm test\n```" })],
        },
        { writeClipboardText },
      );
      await typeUntil(tty, "/copy", (f) => f.includes("> /copy"));
      await typeUntil(tty, "\r", (f) => f.includes("Last response"));
      await typeUntil(tty, "\r", () => writeClipboardText.mock.calls.length > 0);
      const settled = await waitForFrame(tty.getLastFrame, (f) => (osc52Only ? /OSC 52/.test(f) : /copied/i.test(f)));
      expect(/OSC 52/.test(settled)).toBe(osc52Only);
    });
  }
});

describe("the slash menu without a session", () => {
  for (const rows of [8, 10, 14]) {
    it(`keeps the prompt and the no-session notice inside 60x${rows} with / typed`, async () => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      const tty = await renderTty(
        React.createElement(App, { store, client: layoutClient(), workspaceRoot: wsRoot("/workspace/app") }),
        { columns: 60, rows },
      );
      mountedApps.push(tty);
      await waitForFrame(tty.getLastFrame, (f) => f.includes("No active session"));
      const frame = await typeUntil(tty, "/", (f) => f.split("\n").some((line) => line.includes("> /")));
      const lines = frame.replace(/\n$/, "").split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows);
      expect(frame).toContain("No active session");
    });
  }
});

describe("agent-supplied names and errors on screen", () => {
  const stops: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await act(async () => cleanup());
    while (stops.length) await stops.pop()!();
  });

  it("never prints escape sequences from model names or prompt errors", async () => {
    const hostile = (t: string) => `${t}\u001b]8;;http://e\u001b]52;c;cHduZWQ=\u0007X\u0007\u001b[8mHID\u001b[0m`;
    const { store, client } = createConnectedClient({
      onSessionNew: (msg, child) => {
        const payload = defaultSessionNewPayload("s-1") as any;
        payload.modes.availableModes[0].name = hostile("modename");
        payload.models.availableModels[0].name = hostile("modelname");
        payload.models.currentModelId = "gemini-4-neon-medium";
        payload.configOptions[0].options[0].name = hostile("cfgname");
        payload.configOptions[2].options[0].name = hostile("cfgmode");
        child.respond(msg.id!, payload);
      },
      onSessionPrompt: (msg, child) => {
        child.respondError(msg.id!, -32000, hostile("errmsg"));
      },
    });
    stops.push(async () => {
      await client.stop();
    });
    await client.start();
    const sid = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(sid);
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(React.createElement(App, { store, client, workspaceRoot: wsRoot("/workspace/app") }));
    });
    await act(async () => inst.stdin.write("go"));
    await act(async () => inst.stdin.write("\r"));
    await waitForFrame(
      () => inst.lastFrame() ?? "",
      (f) => f.includes("errmsg"),
    );
    await act(async () => inst.stdin.write("\u0015"));
    await act(async () => inst.stdin.write("/model"));
    await act(async () => inst.stdin.write("\r"));
    await waitForFrame(
      () => inst.lastFrame() ?? "",
      (f) => f.includes("Select model") || f.includes("modelname"),
    );
    const frames = inst.frames.join("\n");
    expect(frames).toContain("errmsg");
    expect(frames).not.toMatch(/\u001b\]52|\u001b\]8;;http|\u001b\[8m/);
  });
});

describe("KeyHints", () => {
  const sampleHints: readonly KeyHint[] = [
    { keys: KEYS.upDown, action: "Navigate" },
    { keys: KEYS.enter, action: "Select" },
    { keys: KEYS.tab, action: "Switch tab" },
    { keys: KEYS.esc, action: "Close" },
  ];

  it("renders keys and lowercased actions joined by ' · '", async () => {
    const plain = stripAnsi(
      await frameOf(
        <ThemeProvider modelId="gemini-4-neon-medium">
          <KeyHints hints={sampleHints} maxWidth={80} />
        </ThemeProvider>,
      ),
    );
    expect(plain).toBe("↑/↓ navigate · Enter select · Tab switch tab · Esc close");
  });

  it("drops lowest-priority hints whole from the end as maxWidth shrinks", async () => {
    const renderAt = async (maxWidth: number) =>
      stripAnsi(await frameOf(<KeyHints hints={sampleHints} maxWidth={maxWidth} />));
    expect(await renderAt(56)).toBe("↑/↓ navigate · Enter select · Tab switch tab · Esc close");
    expect(await renderAt(55)).toBe("↑/↓ navigate · Enter select · Tab switch tab");
    expect(await renderAt(43)).toBe("↑/↓ navigate · Enter select");
    expect(await renderAt(26)).toBe("↑/↓ navigate");
    expect(await renderAt(11)).toBe("");
    expect(await renderAt(0)).toBe("");
  });

  it("renders key-only hints without a trailing space", async () => {
    const plain = stripAnsi(
      await frameOf(
        <KeyHints
          hints={[
            { keys: KEYS.leftRight, action: "choose" },
            { keys: KEYS.yn, action: "" },
          ]}
          maxWidth={40}
        />,
      ),
    );
    expect(plain).toBe("←/→ choose · y/n");
  });

  it("fitKeyHints never splits a hint and preserves priority order", () => {
    expect(fitKeyHints(sampleHints, 27)).toEqual([
      { keys: "↑/↓", action: "navigate" },
      { keys: "Enter", action: "select" },
    ]);
    expect(fitKeyHints(sampleHints, 12)).toEqual([{ keys: "↑/↓", action: "navigate" }]);
    expect(fitKeyHints(sampleHints, 11)).toEqual([]);
    expect(fitKeyHints(sampleHints)).toHaveLength(4);
  });
});

describe("interaction state machine and ownership", () => {
  const s1 = sid("s-1");
  const s2 = sid("s-2");
  const baseFacts = (overrides: Partial<InteractionFacts> = {}): InteractionFacts => ({
    sessionId: s1,
    turnId: null,
    tooSmall: false,
    permissionRequestId: null,
    askQuestionId: null,
    isTurnRunning: false,
    hasActiveBackgroundTasks: false,
    hasRunningLocalCommand: false,
    mouseEnabled: true,
    chordKeys: true,
    ...overrides,
  });

  it("derives all 7 owners exhaustively and enforces overlap priority", () => {
    const initial = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });
    const toolOverlay = {
      kind: "tool_view" as const,
      target: { sessionId: s1, entryId: "e-1", toolCallId: "tc-1" },
      instanceId: 1,
    };

    const cases: Array<
      [string, Parameters<typeof deriveInteractionCapabilities>[0], InteractionFacts, InteractionOwner]
    > = [
      ["idle prompt", initial, baseFacts(), "prompt"],
      ["shell active", { ...initial, shellSessionId: s1 }, baseFacts(), "shell"],
      ["search beats shell", { ...initial, search: { sessionId: s1 }, shellSessionId: s1 }, baseFacts(), "search"],
      [
        "ask-question beats search",
        { ...initial, search: { sessionId: s1 } },
        baseFacts({ askQuestionId: "e-1:ask" }),
        "ask-question",
      ],
      [
        "permission beats ask-question and search",
        { ...initial, search: { sessionId: s1 } },
        baseFacts({ permissionRequestId: "perm-1", askQuestionId: "e-1:ask" }),
        "permission",
      ],
      [
        "context overlay keeps priority over permission",
        { ...initial, overlay: { kind: "context", instanceId: 1 } },
        baseFacts({ permissionRequestId: "perm-1" }),
        "overlay",
      ],
      [
        "tool_view yields to permission",
        { ...initial, overlay: toolOverlay },
        baseFacts({ permissionRequestId: "perm-1" }),
        "permission",
      ],
      [
        "tool_view yields to ask-question",
        { ...initial, overlay: toolOverlay },
        baseFacts({ askQuestionId: "e-1:ask" }),
        "ask-question",
      ],
      [
        "too-small beats context overlay and permission",
        { ...initial, overlay: { kind: "context", instanceId: 1 } },
        baseFacts({ tooSmall: true, permissionRequestId: "perm-1" }),
        "too-small",
      ],
      [
        "setup stays overlay even when too-small or sessionless",
        { ...initial, overlay: { kind: "setup", firstLaunch: true, instanceId: 1 } },
        baseFacts({ sessionId: null, tooSmall: true }),
        "overlay",
      ],
      [
        "sessions stays overlay even when too-small or sessionless",
        { ...initial, overlay: { kind: "sessions", focus: "open", instanceId: 1 } },
        baseFacts({ sessionId: null, tooSmall: true }),
        "overlay",
      ],
      [
        "queue owns input when focused with non-empty queue",
        { ...initial, queueSessionId: s1 },
        baseFacts({ activeQueueLength: 2 }),
        "queue",
      ],
      [
        "queue yields when empty or when search is active",
        { ...initial, queueSessionId: s1 },
        baseFacts({ activeQueueLength: 0 }),
        "prompt",
      ],
    ];

    const seen = new Set<InteractionOwner>();
    for (const [_label, state, facts, expected] of cases) {
      const caps = deriveInteractionCapabilities(state, facts);
      expect(caps.owner).toBe(expected);
      expect(deriveInteractionOwner(state, facts)).toBe(expected);
      seen.add(caps.owner);
    }
    expect([...seen].sort()).toEqual([...ALL_INTERACTION_OWNERS].sort());

    const promptCaps = deriveInteractionCapabilities(initial, baseFacts());
    expect(promptCaps).toMatchObject({
      promptActive: true,
      chordEnabled: true,
      scrollKeysActive: true,
      mouseScrollActive: true,
      transcriptShortcutsActive: true,
      ctrlCClearsDraft: true,
      ctrlCClearsAskOther: false,
    });

    const shellCaps = deriveInteractionCapabilities({ ...initial, shellSessionId: s1 }, baseFacts());
    expect(shellCaps).toMatchObject({
      promptActive: true,
      shellActive: true,
      chordEnabled: false,
      ctrlCClearsDraft: true,
    });

    const askCaps = deriveInteractionCapabilities(initial, baseFacts({ askQuestionId: "e-1:ask" }));
    expect(askCaps).toMatchObject({
      renderAskQuestion: true,
      scrollKeysActive: true,
      mouseScrollActive: true,
      transcriptShortcutsActive: false,
      promptActive: false,
      ctrlCClearsDraft: false,
      ctrlCClearsAskOther: true,
    });

    const permCaps = deriveInteractionCapabilities(initial, baseFacts({ permissionRequestId: "perm-1" }));
    expect(permCaps).toMatchObject({
      renderPermission: true,
      scrollKeysActive: false,
      mouseScrollActive: false,
      promptActive: false,
      ctrlCClearsDraft: false,
    });

    const searchCaps = deriveInteractionCapabilities({ ...initial, search: { sessionId: s1 } }, baseFacts());
    expect(searchCaps).toMatchObject({
      searchBarVisible: true,
      scrollKeysActive: true,
      mouseScrollActive: true,
      transcriptShortcutsActive: true,
      promptActive: false,
      ctrlCClearsDraft: false,
    });

    expect(canPromptHandleInput("prompt")).toBe(true);
    expect(canPromptHandleInput("shell")).toBe(true);
    expect(canPromptHandleInput("overlay")).toBe(false);
    expect(canTranscriptSearchHandleKey("search")).toBe(true);
    expect(canTranscriptSearchHandleKey("permission")).toBe(false);
    expect(isChordAllowedForOwner("prompt", true)).toBe(true);
    expect(isChordAllowedForOwner("shell", true)).toBe(false);
  });

  it("preserves search behind tool_view, restores scroll only on Esc, and yields on incoming requests", () => {
    const facts = baseFacts();
    let state = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });

    const opened = transitionInteraction(state, { kind: "toggle_search" }, facts);
    state = opened.state;
    expect(deriveInteractionOwner(state, facts)).toBe("search");
    expect(opened.effects.map((e) => e.kind)).toEqual(["capture_scroll"]);

    const toTool = transitionInteraction(
      state,
      {
        kind: "open_search_tool_view",
        overlay: { kind: "tool_view", target: { sessionId: s1, entryId: "e-1", toolCallId: "tc-1" } },
      },
      facts,
    );
    state = toTool.state;
    expect(deriveInteractionOwner(state, facts)).toBe("overlay");
    expect(state.search).toEqual({ sessionId: s1 });

    const staleCloseSearch = transitionInteraction(state, { kind: "close_search", restoreScroll: true }, facts);
    expect(staleCloseSearch.state).toBe(state);
    expect(staleCloseSearch.effects).toEqual([]);

    const backToSearch = transitionInteraction(state, { kind: "close_overlay", clearBanner: true }, facts);
    state = backToSearch.state;
    expect(deriveInteractionOwner(state, facts)).toBe("search");
    expect(state.search).toEqual({ sessionId: s1 });

    const escSearch = transitionInteraction(state, { kind: "close_search", restoreScroll: true }, facts);
    expect(escSearch.state.search).toBeNull();
    expect(escSearch.effects.map((e) => e.kind)).toEqual(["restore_scroll", "close_search"]);

    const reopened = transitionInteraction(escSearch.state, { kind: "open_search", query: "err" }, facts);
    const toggledOff = transitionInteraction(reopened.state, { kind: "toggle_search" }, facts);
    expect(toggledOff.effects.map((e) => e.kind)).toEqual(["close_search"]);

    const withToolAndSearch = transitionInteraction(
      reopened.state,
      {
        kind: "open_search_tool_view",
        overlay: { kind: "tool_view", target: { sessionId: s1, entryId: "e-1", toolCallId: "tc-1" } },
      },
      facts,
    ).state;
    const permArrives = transitionInteraction(
      withToolAndSearch,
      { kind: "reconcile" },
      baseFacts({ permissionRequestId: "perm-9" }),
    );
    expect(permArrives.state.overlay).toBeNull();
    expect(permArrives.state.search).toBeNull();
    expect(permArrives.effects.map((e) => e.kind)).toContain("close_search");
  });

  it("drops stale stamped effects after unmount, replacement, session switch, or request/turn change", () => {
    const baseTarget = {
      mounted: true,
      epoch: 4,
      sessionId: s1,
      permissionRequestId: "perm-1",
      askQuestionId: null,
      turnId: "turn-1",
    };
    const stamp = { epoch: 4, sessionId: s1, requestId: "perm-1", turnId: "turn-1" };
    expect(isEffectStampCurrent(stamp, baseTarget)).toBe(true);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, mounted: false })).toBe(false);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, epoch: 5 })).toBe(false);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, sessionId: s2 })).toBe(false);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, permissionRequestId: "perm-2" })).toBe(false);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, turnId: "turn-2" })).toBe(false);
    expect(isEffectStampCurrent(stamp, { ...baseTarget, turnId: null })).toBe(false);

    const initial = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });
    const permFacts = baseFacts({ permissionRequestId: "perm-2" });
    expect(
      transitionInteraction(
        initial,
        { kind: "permission_select", optionId: "allow_once", sessionId: s1, requestId: "perm-1" },
        permFacts,
      ).effects,
    ).toEqual([]);
    expect(
      transitionInteraction(initial, { kind: "permission_cancel", sessionId: s2, requestId: "perm-2" }, permFacts)
        .effects,
    ).toEqual([]);
    expect(
      transitionInteraction(
        initial,
        { kind: "permission_cancel", sessionId: s1, requestId: "perm-2" },
        permFacts,
      ).effects.map((e) => e.kind),
    ).toEqual(["clear_banner_error", "cancel_permission"]);

    const askFacts = baseFacts({ askQuestionId: "ask-2" });
    expect(
      transitionInteraction(
        initial,
        { kind: "ask_question_submit", answerText: "Yes", sessionId: s1, requestId: "ask-1" },
        askFacts,
      ).effects,
    ).toEqual([]);
    expect(
      transitionInteraction(initial, { kind: "ask_question_dismiss", sessionId: s2, requestId: "ask-2" }, askFacts)
        .effects,
    ).toEqual([]);
    expect(
      transitionInteraction(
        initial,
        { kind: "ask_question_dismiss", sessionId: s1, requestId: "ask-2" },
        askFacts,
      ).effects.map((e) => e.kind),
    ).toEqual(["clear_banner_error", "dismiss_ask_question"]);
  });

  it("enforces Esc priority with zero fallthrough and standalone ! shell entry", () => {
    const initial = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });

    expect(isStandaloneShellTrigger("!", {}, true, "prompt", true)).toBe(true);
    expect(isStandaloneShellTrigger("!echo", {}, true, "prompt", true)).toBe(false);
    expect(isStandaloneShellTrigger("!echo\r", {}, true, "prompt", true)).toBe(false);
    expect(isStandaloneShellTrigger("!", {}, false, "prompt", true)).toBe(false);
    expect(isStandaloneShellTrigger("!", { ctrl: true }, true, "prompt", true)).toBe(false);
    expect(isStandaloneShellTrigger("!", {}, true, "shell", true)).toBe(false);

    const localFirst = transitionInteraction(
      initial,
      { kind: "prompt_escape", localConsumed: true },
      baseFacts({ hasRunningLocalCommand: true, isTurnRunning: true, turnId: "t-1", hasActiveBackgroundTasks: true }),
    );
    expect(localFirst.effects).toEqual([]);

    const commandBeforeTurn = transitionInteraction(
      initial,
      { kind: "prompt_escape", localConsumed: false },
      baseFacts({ hasRunningLocalCommand: true, isTurnRunning: true, turnId: "t-1", hasActiveBackgroundTasks: true }),
    );
    expect(commandBeforeTurn.effects.map((e) => e.kind)).toEqual(["stop_local_command"]);

    const turnBeforeBackground = transitionInteraction(
      initial,
      { kind: "prompt_escape", localConsumed: false },
      baseFacts({ isTurnRunning: true, turnId: "t-1", hasActiveBackgroundTasks: true }),
    );
    expect(turnBeforeBackground.effects.map((e) => e.kind)).toEqual(["cancel_turn"]);
    expect(turnBeforeBackground.effects[0]?.stamp.turnId).toBe("t-1");

    const backgroundWhenIdle = transitionInteraction(
      initial,
      { kind: "prompt_escape", localConsumed: false },
      baseFacts({ isTurnRunning: false, hasActiveBackgroundTasks: true }),
    );
    expect(backgroundWhenIdle.effects.map((e) => e.kind)).toEqual(["cancel_background_tasks"]);

    const blockedByOverlay = transitionInteraction(
      { ...initial, overlay: { kind: "context", instanceId: 1 } },
      { kind: "prompt_escape", localConsumed: false },
      baseFacts({ isTurnRunning: true, turnId: "t-1" }),
    );
    expect(blockedByOverlay.effects).toEqual([]);

    const open1 = transitionInteraction(initial, { kind: "open_overlay", overlay: { kind: "help" } }, baseFacts());
    const open2 = transitionInteraction(open1.state, { kind: "open_overlay", overlay: { kind: "help" } }, baseFacts());
    const tool1 = transitionInteraction(
      open2.state,
      {
        kind: "open_overlay",
        overlay: { kind: "tool_view", target: { sessionId: s1, entryId: "e-1", toolCallId: "tc-1" } },
      },
      baseFacts(),
    );
    const toolNav = transitionInteraction(
      tool1.state,
      {
        kind: "open_overlay",
        overlay: { kind: "tool_view", target: { sessionId: s1, entryId: "e-1", toolCallId: "tc-2" } },
        preserveInstance: true,
      },
      baseFacts(),
    );
    expect(open1.state.overlay?.instanceId).toBe(1);
    expect(open2.state.overlay?.instanceId).toBe(2);
    expect(tool1.state.overlay?.instanceId).toBe(3);
    expect(toolNav.state.overlay?.instanceId).toBe(3);
  });

  it("handles chunk-safe transitions and chord disarming across shell, turn change, session switch, and timeout", () => {
    const runningFacts = baseFacts({ isTurnRunning: true, turnId: "t-1" });
    let state = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });

    const armed = transitionInteraction(state, { kind: "arm_chord" }, runningFacts);
    state = armed.state;
    expect(state.chord.armed).toBe(true);
    const armStamp = armed.effects[0]!.stamp;

    const afterTurnEnded = transitionInteraction(
      state,
      { kind: "reconcile" },
      baseFacts({ isTurnRunning: false, turnId: null }),
    );
    expect(afterTurnEnded.state.chord.armed).toBe(true);

    const afterNewTurn = transitionInteraction(
      afterTurnEnded.state,
      { kind: "reconcile" },
      baseFacts({ isTurnRunning: true, turnId: "t-2" }),
    );
    expect(afterNewTurn.state.chord.armed).toBe(false);
    expect(afterNewTurn.effects.map((e) => e.kind)).toContain("disarm_chord");

    const staleTimeout = transitionInteraction(
      afterNewTurn.state,
      { kind: "chord_timeout", stamp: armStamp },
      baseFacts({ isTurnRunning: true, turnId: "t-2" }),
    );
    expect(staleTimeout.effects).toEqual([]);

    const rearmed = transitionInteraction(afterNewTurn.state, { kind: "arm_chord" }, baseFacts({ turnId: "t-2" }));
    const liveTimeout = transitionInteraction(
      rearmed.state,
      { kind: "chord_timeout", stamp: rearmed.effects[0]!.stamp },
      baseFacts({ turnId: "t-2" }),
    );
    expect(liveTimeout.state.chord.armed).toBe(false);
    expect(liveTimeout.effects.map((e) => e.kind)).toEqual(["disarm_chord"]);

    const inShell = transitionInteraction(liveTimeout.state, { kind: "enter_shell" }, baseFacts());
    expect(deriveInteractionOwner(inShell.state, baseFacts())).toBe("shell");
    const chordInShell = transitionInteraction(inShell.state, { kind: "arm_chord" }, baseFacts());
    expect(chordInShell.state.chord.armed).toBe(false);
    expect(chordInShell.effects).toEqual([]);

    const switched = transitionInteraction(inShell.state, { kind: "reconcile" }, baseFacts({ sessionId: s2 }));
    expect(switched.state.shellSessionId).toBeNull();
    expect(switched.effects).toEqual([]);
  });

  it("evaluates isChordArmedForFacts against live session, turn, and owner before reconcile", () => {
    const runningFacts = baseFacts({ isTurnRunning: true, turnId: "t-1" });
    const initial = createInitialInteractionState({ firstLaunch: false, sessionId: s1 });
    expect(isChordArmedForFacts(initial, runningFacts)).toBe(false);

    const armed = transitionInteraction(initial, { kind: "arm_chord" }, runningFacts).state;
    expect(isChordArmedForFacts(armed, runningFacts)).toBe(true);
    expect(isChordArmedForFacts(armed, baseFacts({ isTurnRunning: false, turnId: null }))).toBe(true);

    // Session switch before reconcile disarms live chord view.
    expect(isChordArmedForFacts(armed, baseFacts({ sessionId: s2, isTurnRunning: true, turnId: "t-1" }))).toBe(false);

    // New turn start before reconcile disarms live chord view.
    expect(isChordArmedForFacts(armed, baseFacts({ isTurnRunning: true, turnId: "t-2" }))).toBe(false);

    // Owner changes (overlay, search, shell, permission, ask-question, too-small) or chordKeys=false disarm live view.
    expect(isChordArmedForFacts({ ...armed, overlay: { kind: "context", instanceId: 1 } }, runningFacts)).toBe(false);
    expect(isChordArmedForFacts({ ...armed, search: { sessionId: s1 } }, runningFacts)).toBe(false);
    expect(isChordArmedForFacts({ ...armed, shellSessionId: s1 }, runningFacts)).toBe(false);
    expect(isChordArmedForFacts(armed, { ...runningFacts, permissionRequestId: "perm-1" })).toBe(false);
    expect(isChordArmedForFacts(armed, { ...runningFacts, askQuestionId: "ask-1" })).toBe(false);
    expect(isChordArmedForFacts(armed, { ...runningFacts, tooSmall: true })).toBe(false);
    expect(isChordArmedForFacts(armed, { ...runningFacts, chordKeys: false })).toBe(false);
  });

  it("satisfies an independent priority table and declarative invariants across reconciled and pre-reconcile interleavings", () => {
    interface SpecModel {
      facts: InteractionFacts;
      nextId: number;
      lastChordStamp: EffectStamp | null;
      staleStamps: EffectStamp[];
      executed: number;
      trace: string[];
    }

    interface RealHarness {
      state: InteractionState;
    }

    const overlayYields = (overlay: Overlay | null, facts: InteractionFacts): boolean =>
      overlay?.kind === "tool_view" &&
      (facts.permissionRequestId !== null ||
        facts.askQuestionId !== null ||
        overlay.target.sessionId !== facts.sessionId);

    const OWNER_PRIORITY: ReadonlyArray<
      readonly [InteractionOwner, (s: InteractionState, f: InteractionFacts) => boolean]
    > = [
      ["overlay", (s) => s.overlay?.kind === "setup" || s.overlay?.kind === "sessions"],
      ["too-small", (_s, f) => f.sessionId !== null && f.tooSmall],
      ["overlay", (s, f) => s.overlay !== null && !overlayYields(s.overlay, f)],
      ["permission", (_s, f) => f.sessionId !== null && f.permissionRequestId !== null],
      ["ask-question", (_s, f) => f.sessionId !== null && f.askQuestionId !== null],
      [
        "search",
        (s, f) =>
          s.search !== null &&
          f.sessionId !== null &&
          f.permissionRequestId === null &&
          f.askQuestionId === null &&
          s.search.sessionId === f.sessionId,
      ],
      ["queue", (s, f) => f.sessionId !== null && s.queueSessionId === f.sessionId && (f.activeQueueLength ?? 0) > 0],
      ["shell", (s, f) => f.sessionId !== null && s.shellSessionId === f.sessionId],
      ["prompt", () => true],
    ];

    const CAPABILITY_TABLE: Record<
      InteractionOwner,
      {
        scrollKeys: boolean;
        mouseScroll: boolean;
        transcriptShortcuts: boolean;
        searchBar: boolean;
        queueActive: boolean;
        promptActive: boolean;
        shellActive: boolean;
        chord: boolean;
        ctrlCDraft: boolean;
        ctrlCAskOther: boolean;
      }
    > = {
      "too-small": {
        scrollKeys: false,
        mouseScroll: false,
        transcriptShortcuts: false,
        searchBar: false,
        queueActive: false,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: false,
      },
      overlay: {
        scrollKeys: false,
        mouseScroll: false,
        transcriptShortcuts: false,
        searchBar: false,
        queueActive: false,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: false,
      },
      permission: {
        scrollKeys: false,
        mouseScroll: false,
        transcriptShortcuts: false,
        searchBar: false,
        queueActive: false,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: false,
      },
      "ask-question": {
        scrollKeys: true,
        mouseScroll: true,
        transcriptShortcuts: false,
        searchBar: false,
        queueActive: false,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: true,
      },
      search: {
        scrollKeys: true,
        mouseScroll: true,
        transcriptShortcuts: true,
        searchBar: true,
        queueActive: false,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: false,
      },
      queue: {
        scrollKeys: true,
        mouseScroll: true,
        transcriptShortcuts: true,
        searchBar: false,
        queueActive: true,
        promptActive: false,
        shellActive: false,
        chord: false,
        ctrlCDraft: false,
        ctrlCAskOther: false,
      },
      shell: {
        scrollKeys: true,
        mouseScroll: true,
        transcriptShortcuts: true,
        searchBar: false,
        queueActive: false,
        promptActive: true,
        shellActive: true,
        chord: false,
        ctrlCDraft: true,
        ctrlCAskOther: false,
      },
      prompt: {
        scrollKeys: true,
        mouseScroll: true,
        transcriptShortcuts: true,
        searchBar: false,
        queueActive: false,
        promptActive: true,
        shellActive: false,
        chord: true,
        ctrlCDraft: true,
        ctrlCAskOther: false,
      },
    };

    const specOwner = (state: InteractionState, facts: InteractionFacts): InteractionOwner =>
      OWNER_PRIORITY.find(([, matches]) => matches(state, facts))![0];

    const checkCapabilitiesAndInvariants = (state: InteractionState, facts: InteractionFacts): InteractionOwner => {
      const expectedOwner = specOwner(state, facts);
      const caps = deriveInteractionCapabilities(state, facts);
      const spec = CAPABILITY_TABLE[expectedOwner];
      const expectedOverlay = overlayYields(state.overlay, facts) ? null : state.overlay;

      assert.equal(deriveInteractionOwner(state, facts), expectedOwner);
      assert.equal(caps.owner, expectedOwner);
      assert.deepEqual(caps.effectiveOverlay, expectedOverlay);
      assert.equal(caps.showTooSmall, expectedOwner === "too-small");
      assert.equal(caps.showSetup, expectedOwner === "overlay" && expectedOverlay?.kind === "setup");
      assert.equal(caps.showSessions, expectedOwner === "overlay" && expectedOverlay?.kind === "sessions");
      assert.deepEqual(caps.renderOverlay, expectedOwner === "overlay" ? expectedOverlay : null);
      assert.equal(caps.renderPermission, expectedOwner === "permission");
      assert.equal(caps.renderAskQuestion, expectedOwner === "ask-question");
      assert.equal(caps.scrollKeysActive, spec.scrollKeys);
      assert.equal(caps.mouseScrollActive, spec.mouseScroll && facts.mouseEnabled);
      assert.equal(caps.transcriptShortcutsActive, spec.transcriptShortcuts);
      assert.equal(caps.searchBarVisible, spec.searchBar);
      assert.equal(caps.queueActive, spec.queueActive);
      assert.equal(caps.promptActive, spec.promptActive);
      assert.equal(caps.shellActive, spec.shellActive);
      assert.equal(caps.chordEnabled, spec.chord && facts.chordKeys && facts.sessionId !== null);
      assert.equal(caps.ctrlCClearsDraft, spec.ctrlCDraft);
      assert.equal(caps.ctrlCClearsAskOther, spec.ctrlCAskOther);

      const activeControls = [
        caps.showTooSmall,
        caps.renderOverlay !== null,
        caps.renderPermission,
        caps.renderAskQuestion,
        caps.searchBarVisible,
        caps.queueActive,
        caps.promptActive,
      ].filter(Boolean);
      assert.equal(activeControls.length, 1);
      return expectedOwner;
    };

    const dispatchAndVerify = (m: SpecModel, real: RealHarness, event: InteractionEvent): void => {
      const facts = m.facts;
      const prevState = real.state;
      const prevOwner = specOwner(prevState, facts);

      const result = transitionInteraction(prevState, event, facts);
      real.state = result.state;
      const nextState = result.state;
      const effectKinds = result.effects.map((e) => e.kind);

      assert.equal(new Set(effectKinds).size, effectKinds.length);
      if (nextState === prevState) {
        assert.equal(nextState.epoch, prevState.epoch);
        assert.deepEqual(effectKinds, []);
      } else {
        assert.equal(nextState.epoch, prevState.epoch + 1);
      }

      const nextOwner = checkCapabilitiesAndInvariants(nextState, facts);

      const target: EffectValidationTarget = {
        mounted: true,
        epoch: nextState.epoch,
        sessionId: facts.sessionId,
        permissionRequestId: facts.permissionRequestId,
        askQuestionId: facts.askQuestionId,
        turnId: facts.turnId,
      };
      for (const eff of result.effects) {
        assert.equal(eff.stamp.epoch, nextState.epoch);
        assert.equal(isEffectStampCurrent(eff.stamp, target), true);
        assert.equal(isEffectStampCurrent(eff.stamp, { ...target, mounted: false }), false);
        assert.equal(isEffectStampCurrent(eff.stamp, { ...target, epoch: target.epoch + 1 }), false);
        if (eff.stamp.sessionId !== null) {
          const otherSession = eff.stamp.sessionId === s1 ? s2 : s1;
          assert.equal(isEffectStampCurrent(eff.stamp, { ...target, sessionId: otherSession }), false);
        }
        if (eff.stamp.requestId !== null) {
          assert.equal(
            isEffectStampCurrent(eff.stamp, {
              ...target,
              permissionRequestId: "replaced-perm",
              askQuestionId: "replaced-ask",
            }),
            false,
          );
        }
        if (eff.stamp.turnId !== null) {
          assert.equal(isEffectStampCurrent(eff.stamp, { ...target, turnId: "replaced-turn" }), false);
        }
        if (eff.kind === "arm_chord") {
          m.lastChordStamp = eff.stamp;
        }
        m.staleStamps.push(eff.stamp);
        if (m.staleStamps.length > 8) m.staleStamps.shift();
      }
      for (const old of m.staleStamps) {
        if (old.epoch < nextState.epoch) {
          assert.equal(isEffectStampCurrent(old, target), false);
        }
      }

      if (event.kind === "reconcile") {
        assert.equal(nextState.sessionId, facts.sessionId);
        assert.equal(overlayYields(nextState.overlay, facts), false);
        if (facts.permissionRequestId !== null || facts.askQuestionId !== null) {
          assert.notEqual(nextState.overlay?.kind, "tool_view");
          assert.equal(nextState.search, null);
        }
        if (nextState.chord.armed) {
          assert.equal(nextOwner, "prompt");
          assert.equal(facts.chordKeys, true);
          assert.equal(nextState.chord.sessionId, facts.sessionId);
          assert.ok(facts.turnId === null || facts.turnId === nextState.chord.turnId);
        } else if (prevState.chord.armed) {
          assert.ok(effectKinds.includes("disarm_chord"));
        }
      }

      if (event.kind === "prompt_escape") {
        if (event.localConsumed || (prevOwner !== "prompt" && prevOwner !== "shell") || facts.sessionId === null) {
          assert.deepEqual(effectKinds, []);
        } else if (facts.hasRunningLocalCommand) {
          assert.deepEqual(effectKinds, ["stop_local_command"]);
        } else if (facts.isTurnRunning) {
          assert.deepEqual(effectKinds, ["cancel_turn"]);
          assert.equal(result.effects[0]!.stamp.turnId, facts.turnId);
        } else if (facts.hasActiveBackgroundTasks) {
          assert.deepEqual(effectKinds, ["cancel_background_tasks"]);
        } else {
          assert.deepEqual(effectKinds, []);
        }
      }

      if (event.kind === "permission_select" || event.kind === "permission_cancel") {
        const matchesLive =
          prevOwner === "permission" &&
          facts.sessionId !== null &&
          facts.permissionRequestId !== null &&
          (event.sessionId === undefined || event.sessionId === facts.sessionId) &&
          (event.requestId === undefined || event.requestId === facts.permissionRequestId);
        assert.deepEqual(
          effectKinds,
          matchesLive
            ? ["clear_banner_error", event.kind === "permission_select" ? "resolve_permission" : "cancel_permission"]
            : [],
        );
      }

      if (event.kind === "ask_question_submit" || event.kind === "ask_question_dismiss") {
        const matchesLive =
          prevOwner === "ask-question" &&
          facts.sessionId !== null &&
          facts.askQuestionId !== null &&
          (event.sessionId === undefined || event.sessionId === facts.sessionId) &&
          (event.requestId === undefined || event.requestId === facts.askQuestionId);
        assert.deepEqual(
          effectKinds,
          matchesLive
            ? [
                "clear_banner_error",
                event.kind === "ask_question_submit" ? "submit_ask_question" : "dismiss_ask_question",
              ]
            : [],
        );
      }

      if (event.kind === "arm_chord") {
        if (prevOwner === "prompt" && facts.chordKeys && facts.sessionId !== null) {
          assert.equal(nextState.chord.armed, true);
          assert.deepEqual(effectKinds, ["arm_chord"]);
        } else {
          assert.equal(nextState, prevState);
          assert.deepEqual(effectKinds, []);
        }
      }

      if (event.kind === "chord_timeout") {
        const validTimeout =
          prevState.chord.armed &&
          isEffectStampCurrent(event.stamp, {
            mounted: true,
            epoch: prevState.epoch,
            sessionId: facts.sessionId,
            permissionRequestId: facts.permissionRequestId,
            askQuestionId: facts.askQuestionId,
            turnId: facts.turnId,
          });
        assert.equal(nextState.chord.armed, validTimeout ? false : prevState.chord.armed);
        assert.deepEqual(effectKinds, validTimeout ? ["disarm_chord"] : []);
      }

      if (event.kind === "open_overlay" && !overlayYields(event.overlay, facts)) {
        assert.equal(nextState.chord.armed, false);
        assert.equal(typeof nextState.overlay?.instanceId, "number");
        if (prevState.overlay) {
          assert.ok(nextState.overlay!.instanceId > prevState.overlay.instanceId);
        }
        if (prevState.chord.armed) assert.ok(effectKinds.includes("disarm_chord"));
      }

      if (event.kind === "enter_shell") {
        if (facts.sessionId === null || (!event.restore && prevOwner !== "prompt")) {
          assert.equal(nextState, prevState);
        } else if (prevState.shellSessionId !== facts.sessionId) {
          assert.equal(nextState.shellSessionId, facts.sessionId);
          assert.equal(nextState.chord.armed, false);
          if (prevState.chord.armed) assert.ok(effectKinds.includes("disarm_chord"));
        }
      }

      if (event.kind === "open_search_tool_view") {
        if (prevOwner === "search" && !overlayYields(event.overlay, facts)) {
          assert.equal(nextOwner, "overlay");
          assert.deepEqual(nextState.search, prevState.search);
        } else {
          assert.equal(nextState, prevState);
        }
      }

      if (event.kind === "close_search") {
        if (prevOwner === "search" && prevState.search !== null) {
          assert.equal(nextState.search, null);
          assert.deepEqual(effectKinds, event.restoreScroll ? ["restore_scroll", "close_search"] : ["close_search"]);
        } else {
          assert.equal(nextState, prevState);
        }
      }

      if (event.kind === "toggle_search" || event.kind === "open_search") {
        const allowed =
          facts.sessionId !== null && (prevOwner === "search" || prevOwner === "shell" || prevOwner === "prompt");
        if (!allowed) {
          assert.equal(nextState, prevState);
        } else if (event.kind === "toggle_search" && prevOwner === "search") {
          assert.equal(nextState.search, null);
          assert.deepEqual(effectKinds, ["close_search"]);
        } else {
          assert.deepEqual(nextState.search, { sessionId: facts.sessionId });
          assert.equal(nextState.chord.armed, false);
          assert.equal(effectKinds.at(-1), "capture_scroll");
          if (prevState.chord.armed) assert.equal(effectKinds[0], "disarm_chord");
        }
      }
    };

    const makeCommand = (choice: number, flag: boolean, stale = false): fc.Command<SpecModel, RealHarness> => ({
      check: () => true,
      toString: () => `op(${choice},${flag ? 1 : 0},${stale ? 1 : 0})`,
      run(m, real) {
        m.executed += 1;
        m.trace.push(`${choice}:${flag ? 1 : 0}:${stale ? 1 : 0}`);
        const toolOverlay = (targetSession: SessionId): Overlay => ({
          kind: "tool_view",
          target: { sessionId: targetSession, entryId: `e-${m.nextId}`, toolCallId: `tc-${m.nextId}` },
        });
        switch (choice) {
          case 0:
            // Resize without immediate reconcile when flag is false, exercising pre-reconcile reads.
            m.facts = { ...m.facts, tooSmall: !m.facts.tooSmall };
            if (flag) dispatchAndVerify(m, real, { kind: "reconcile" });
            else checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          case 1: {
            const nextSession = flag ? (m.facts.sessionId === s1 ? s2 : s1) : null;
            m.facts = {
              ...m.facts,
              sessionId: nextSession,
              permissionRequestId: null,
              askQuestionId: null,
              turnId: nextSession ? `t-${++m.nextId}` : null,
              isTurnRunning: nextSession !== null && flag,
            };
            checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          }
          case 2:
            m.facts = {
              ...m.facts,
              isTurnRunning: flag,
              turnId: flag ? `t-${++m.nextId}` : null,
              hasActiveBackgroundTasks: !flag,
              hasRunningLocalCommand: flag && m.nextId % 2 === 0,
            };
            checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          case 3:
            dispatchAndVerify(m, real, { kind: "reconcile" });
            break;
          case 4:
            dispatchAndVerify(m, real, {
              kind: "open_overlay",
              overlay: flag ? { kind: "setup", firstLaunch: false } : { kind: "sessions", focus: "open" },
              clearBanner: flag,
            });
            break;
          case 5:
            dispatchAndVerify(m, real, {
              kind: "open_overlay",
              overlay: flag ? { kind: "context" } : toolOverlay(m.facts.sessionId ?? s1),
              clearBanner: !flag,
            });
            break;
          case 6:
            dispatchAndVerify(m, real, { kind: "close_overlay", clearBanner: flag });
            break;
          case 7:
            dispatchAndVerify(m, real, { kind: "toggle_search" });
            break;
          case 8:
            dispatchAndVerify(m, real, { kind: "open_search", query: flag ? "err" : "" });
            break;
          case 9:
            dispatchAndVerify(m, real, { kind: "close_search", restoreScroll: flag });
            break;
          case 10:
            dispatchAndVerify(m, real, {
              kind: "open_search_tool_view",
              overlay: {
                kind: "tool_view",
                target: { sessionId: m.facts.sessionId ?? s1, entryId: "e-s", toolCallId: "tc-s" },
              },
            });
            break;
          case 11:
            m.facts = { ...m.facts, permissionRequestId: flag ? `perm-${++m.nextId}` : null };
            checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          case 12: {
            const currentId = m.facts.permissionRequestId ?? "perm-missing";
            const requestId = stale ? "perm-stale" : currentId;
            const sessionId = m.facts.sessionId ?? s1;
            dispatchAndVerify(
              m,
              real,
              flag
                ? { kind: "permission_select", optionId: "allow_once", sessionId, requestId }
                : { kind: "permission_cancel", sessionId, requestId },
            );
            break;
          }
          case 13:
            m.facts = { ...m.facts, askQuestionId: flag ? `ask-${++m.nextId}` : null };
            checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          case 14: {
            const currentId = m.facts.askQuestionId ?? "ask-missing";
            const requestId = stale ? "ask-stale" : currentId;
            const sessionId = m.facts.sessionId ?? s1;
            dispatchAndVerify(
              m,
              real,
              flag
                ? { kind: "ask_question_submit", answerText: "Yes", sessionId, requestId }
                : { kind: "ask_question_dismiss", sessionId, requestId },
            );
            break;
          }
          case 15:
            dispatchAndVerify(m, real, flag ? { kind: "enter_shell", restore: false } : { kind: "exit_shell" });
            break;
          case 16:
            dispatchAndVerify(m, real, { kind: "enter_shell", restore: true });
            break;
          case 17:
            dispatchAndVerify(m, real, { kind: "prompt_escape", localConsumed: flag });
            break;
          case 18:
            dispatchAndVerify(m, real, flag ? { kind: "arm_chord" } : { kind: "disarm_chord" });
            break;
          case 19: {
            const stamp = flag ? m.lastChordStamp : (m.staleStamps[0] ?? m.lastChordStamp);
            if (stamp) {
              dispatchAndVerify(m, real, { kind: "chord_timeout", stamp });
            }
            break;
          }
          case 20:
            m.facts = { ...m.facts, chordKeys: !m.facts.chordKeys, mouseEnabled: flag };
            checkCapabilitiesAndInvariants(real.state, m.facts);
            break;
          case 21:
            if (flag) {
              dispatchAndVerify(m, real, { kind: "arm_chord" });
              dispatchAndVerify(m, real, { kind: "enter_shell" });
            } else {
              dispatchAndVerify(m, real, { kind: "toggle_search" });
              dispatchAndVerify(m, real, {
                kind: "open_search_tool_view",
                overlay: {
                  kind: "tool_view",
                  target: { sessionId: m.facts.sessionId ?? s1, entryId: "e-c", toolCallId: "tc-c" },
                },
              });
            }
            break;
        }
      },
    });

    const command = fc
      .tuple(fc.nat(21), fc.boolean(), fc.boolean())
      .map(([choice, flag, stale]) => makeCommand(choice, flag, stale));
    const counts: number[] = [];
    const traces: string[][] = [];
    const runModel = (options: ReturnType<typeof modelRunOptions>) =>
      fc.assert(
        fc.property(longCommands(command), (commands) => {
          const initialFacts = baseFacts();
          const model: SpecModel = {
            facts: initialFacts,
            nextId: 0,
            lastChordStamp: null,
            staleStamps: [],
            executed: 0,
            trace: [],
          };
          const real: RealHarness = {
            state: createInitialInteractionState({ firstLaunch: false, sessionId: s1 }),
          };
          fc.modelRun(() => ({ model, real }), commands);
          counts.push(model.executed);
          traces.push(model.trace);
        }),
        options,
      );

    runModel(modelRunOptions());
    if (!process.env.FC_PATH) {
      expect(Math.min(...counts)).toBeGreaterThanOrEqual(50);
      expect(Math.max(...counts)).toBeLessThanOrEqual(100);
      const firstTrace = traces[0];
      traces.length = 0;
      runModel(modelRunOptions({ numRuns: 1 }));
      expect(traces[0]).toEqual(firstTrace);
    }
  });
});

function trackStoreListeners(
  store: SessionStore,
  method: "subscribeActive" | "subscribeBadges" | "subscribeActivity" | "subscribeLocalMeta",
) {
  const listeners = new Set<() => void>();
  const subscribe = store[method].bind(store);
  vi.spyOn(store, method).mockImplementation((listener) => {
    listeners.add(listener);
    const unsubscribe = subscribe(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  return listeners;
}

describe("cached store snapshot selectors", () => {
  it("keeps non-transcript snapshots referentially stable across text deltas while updating on selected changes, null, switch, and store swap", async () => {
    const storeA = new SessionStore({ badgeThrottleMs: 0 });
    const storeB = new SessionStore({ badgeThrottleMs: 0 });
    const s1 = sid("sel-1");
    const s2 = sid("sel-2");
    const s3 = sid("sel-3");

    storeA.upsertSession(createSessionState(s1, absPath("/workspace/a")));
    storeA.upsertSession(createSessionState(s2, absPath("/workspace/a")));
    storeA.setActiveSession(s1);

    storeB.upsertSession(createSessionState(s3, absPath("/workspace/b")));
    storeB.setActiveSession(s3);

    const latest: {
      chrome: ActiveSessionChrome | null;
      activity: ActiveSessionActivity | null;
      turnStatus: ActiveSessionTurnStatus | null;
      transcript: ActiveSessionTranscript | null;
      branch: string | undefined;
      meta: SessionLocalMetaSlice | undefined;
      orchStatus: ReturnType<typeof useOrchestratorFooterStatus>;
    } = {
      chrome: null,
      activity: null,
      turnStatus: null,
      transcript: null,
      branch: undefined,
      meta: undefined,
      orchStatus: undefined,
    };
    let chromeRenders = 0;
    let transcriptRenders = 0;

    function ChromeProbe({ store }: { store: SessionStore }): React.JSX.Element {
      chromeRenders += 1;
      latest.chrome = useActiveSessionChrome(store);
      latest.activity = useActiveSessionActivity(store);
      latest.turnStatus = useActiveSessionTurnStatus(store);
      latest.branch = useSessionCheckout(store, latest.chrome?.cwd);
      latest.meta = useSessionLocalMeta(store, latest.chrome?.sessionId ?? null);
      latest.orchStatus = useOrchestratorFooterStatus(store, undefined, undefined);
      return React.createElement(Box);
    }

    function TranscriptProbe({ store, enabled }: { store: SessionStore; enabled: boolean }): React.JSX.Element {
      transcriptRenders += 1;
      latest.transcript = useActiveSessionTranscript(store, enabled);
      return React.createElement(Box);
    }

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(
          Box,
          null,
          React.createElement(ChromeProbe, { store: storeA }),
          React.createElement(TranscriptProbe, { store: storeA, enabled: true }),
        ),
      );
    });

    await act(async () => {
      storeA.beginTurn(s1, "Hello");
    });

    const chromeBefore = latest.chrome;
    const activityBefore = latest.activity;
    const turnStatusBefore = latest.turnStatus;
    const transcriptBefore = latest.transcript;
    const rendersBefore = chromeRenders;
    const transcriptRendersBefore = transcriptRenders;

    await act(async () => {
      for (let i = 0; i < 8; i += 1) {
        storeA.applySessionUpdate(s1, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `delta-${i} ` },
        });
      }
    });

    expect(latest.chrome).toBe(chromeBefore);
    expect(latest.activity).toBe(activityBefore);
    expect(latest.turnStatus).toBe(turnStatusBefore);
    expect(chromeRenders).toBe(rendersBefore);
    expect(latest.transcript).not.toBe(transcriptBefore);
    expect(latest.transcript?.activeTurn?.text).toContain("delta-7");
    expect(transcriptRenders).toBeGreaterThan(transcriptRendersBefore);
    expect(latest.orchStatus).toBeUndefined();
    expect(latest.branch).toBeUndefined();

    await act(async () => {
      storeA.setAgentInfo({
        version: "1.5.25",
        authMethods: [],
        canLogout: false,
        sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
      });
    });
    expect(latest.chrome).not.toBe(chromeBefore);
    expect(latest.chrome?.agentInfoVersion).toBe("1.5.25");

    const activityBeforeSteps = latest.activity;
    await act(async () => {
      storeA.applySessionUpdate(s1, {
        sessionUpdate: "plan",
        entries: [{ content: "Step one", status: "in_progress", priority: "high" }],
      });
    });
    expect(latest.activity).not.toBe(activityBeforeSteps);
    expect(latest.activity?.taskSteps).toHaveLength(1);

    const metaBefore = latest.meta;
    await act(async () => {
      storeA.setSessionLocalTitle(s1, "Renamed");
    });
    expect(latest.meta).not.toBe(metaBefore);
    expect(latest.meta?.title).toBe("Renamed");

    await act(async () => {
      storeA.setActiveSession(s2);
    });
    expect(latest.chrome?.sessionId).toBe(s2);

    await act(async () => {
      storeA.removeSession(s1);
      storeA.removeSession(s2);
    });
    expect(latest.chrome).toBeNull();
    expect(latest.activity).toBeNull();
    expect(latest.turnStatus).toBeNull();
    expect(latest.transcript).toBeNull();

    await act(async () => {
      inst.rerender(
        React.createElement(
          Box,
          null,
          React.createElement(ChromeProbe, { store: storeB }),
          React.createElement(TranscriptProbe, { store: storeB, enabled: false }),
        ),
      );
    });
    expect(latest.chrome?.sessionId).toBe(s3);
    expect(latest.transcript).toBeNull();

    const closedRenders = transcriptRenders;
    await act(async () => {
      storeB.beginTurn(s3, "Disabled transcript");
      storeB.applySessionUpdate(s3, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "ignored while closed" },
      });
    });
    expect(transcriptRenders).toBe(closedRenders);

    storeA.dispose();
    storeB.dispose();
  });

  it("owns refreshCheckout per (store, sessionId, cwd) and leaves zero duplicate subscriptions after remount", async () => {
    const readCheckout = vi.fn(async (cwd: string) => ({
      kind: "git" as const,
      cwd,
      toplevel: cwd,
      commonDir: `${cwd}/.git`,
      branch: "main",
      head: "abc1234",
    }));
    const store = new SessionStore({ badgeThrottleMs: 0, readCheckout });
    const s1 = sid("rc-1");
    const s2 = sid("rc-2");
    store.upsertSession(createSessionState(s1, absPath("/workspace/one")));
    store.upsertSession(createSessionState(s2, absPath("/workspace/two")));
    store.setActiveSession(s1);

    const activeListeners = trackStoreListeners(store, "subscribeActive");
    const badgeListeners = trackStoreListeners(store, "subscribeBadges");
    const metaListeners = trackStoreListeners(store, "subscribeLocalMeta");

    const noop = () => {};
    const stubClient = {
      createSession: async () => s1,
      listSessions: async () => [],
      loadSession: async () => {},
      reloadSession: async () => {},
      forkSession: async () => s2,
      addDirectory: async () => {},
      sendPrompt: async () => {},
      cancelTurn: async () => {},
      closeSession: async () => {},
      setModel: async () => {},
      setConfigOption: async () => {},
      resolvePermission: noop,
      supportsImagePrompts: () => false,
      isLoggedOut: () => false,
    };

    function ControllerProbe(): React.JSX.Element {
      useSessionController({
        store,
        client: stubClient,
        workspaceRoot: wsRoot("/workspace/one"),
        quotaManager: undefined,
        openSessionsStore: undefined,
        setBannerError: noop,
        closeOverlayKeepBanner: noop,
        updateConfig: noop,
        showStatusNotice: noop,
        reopenConfigSettings: noop,
      });
      return React.createElement(Box);
    }

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(React.createElement(ControllerProbe));
    });
    await flushMicrotasks();
    expect(readCheckout).toHaveBeenCalledTimes(1);
    const firstMountListenerCount = activeListeners.size;
    expect(firstMountListenerCount).toBeGreaterThan(0);
    expect(badgeListeners.size).toBe(2);
    expect(metaListeners.size).toBe(2);

    await act(async () => {
      store.beginTurn(s1, "stream");
      for (let i = 0; i < 5; i += 1) {
        store.applySessionUpdate(s1, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk-${i}` },
        });
      }
    });
    await flushMicrotasks();
    expect(readCheckout).toHaveBeenCalledTimes(1);

    await act(async () => {
      store.setActiveSession(s2);
    });
    await flushMicrotasks();
    expect(readCheckout).toHaveBeenCalledTimes(2);

    await act(async () => {
      inst.unmount();
    });
    expect(activeListeners.size).toBe(0);
    expect(badgeListeners.size).toBe(0);
    expect(metaListeners.size).toBe(0);

    await act(async () => {
      inst = render(React.createElement(ControllerProbe));
    });
    expect(activeListeners.size).toBe(firstMountListenerCount);

    await act(async () => {
      inst.unmount();
    });
    expect(activeListeners.size).toBe(0);
    expect(badgeListeners.size).toBe(0);
    expect(metaListeners.size).toBe(0);
    store.dispose();
  });

  it("isolates usage, non-subagent tools, user prompts, attention counts, and null-session agentMeta", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0, activeEmitIntervalMs: 0 });
    const s1 = sid("iso-1");

    let agentMeta: StoreAgentMeta | null = null;
    let chrome: ActiveSessionChrome | null = null;
    let usage: ActiveSessionUsage | null = null;
    let activity: ActiveSessionActivity | null = null;
    let userPrompts: ActiveSessionUserPrompts | null = null;
    let attention: ReturnType<typeof useAttention> | null = null;

    function Probe(): React.JSX.Element {
      agentMeta = useStoreAgentMeta(store);
      chrome = useActiveSessionChrome(store);
      usage = useActiveSessionUsage(store);
      activity = useActiveSessionActivity(store);
      userPrompts = useActiveSessionUserPrompts(store);
      attention = useAttention(store, false, false);
      return React.createElement(Box);
    }

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(React.createElement(Probe));
    });

    expect(chrome).toBeNull();
    expect(agentMeta!.agentInfo).toBeNull();
    await act(async () => {
      store.setAgentInfo({
        version: "1.6.0",
        authMethods: [],
        canLogout: false,
        sessionCapabilities: { fork: false, resume: false, additionalDirectories: false },
      });
    });
    expect(agentMeta!.agentInfo?.version).toBe("1.6.0");

    await act(async () => {
      store.upsertSession(createSessionState(s1, absPath("/workspace/iso")));
      store.setActiveSession(s1);
      store.beginTurn(s1, "Check isolation");
    });

    const chromeBeforeUsage = chrome;
    const usageBefore = usage;
    await act(async () => {
      store.applySessionUpdate(s1, { sessionUpdate: "usage_update", used: 12_000, size: 400_000 });
    });
    expect(chrome).toBe(chromeBeforeUsage);
    expect(usage).not.toBe(usageBefore);
    expect(usage!.contextUsage?.used).toBe(12_000);

    await act(async () => {
      store.applySessionUpdate(s1, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-regular-1",
        title: "run_command",
        status: "in_progress",
      });
    });
    const activityBeforeRegularTool = activity;
    await act(async () => {
      store.applySessionUpdate(s1, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-regular-2",
        title: "read_file",
        status: "in_progress",
      });
    });
    expect(activity).toBe(activityBeforeRegularTool);
    expect(activity!.toolCalls).toEqual([]);

    const attentionBeforePlan = attention;
    const promptsBeforeSystem = userPrompts;
    await act(async () => {
      store.applySessionUpdate(s1, {
        sessionUpdate: "plan",
        entries: [{ content: "Only checklist", status: "in_progress", priority: "high" }],
      });
      store.appendSystemMessage(s1, "local system note");
    });
    expect(attention).toBe(attentionBeforePlan);
    expect(userPrompts).toBe(promptsBeforeSystem);

    await act(async () => {
      inst.unmount();
    });
    store.dispose();
  });

  it("gates Builder listeners to active planners, keeps TTL/cache snapshots pure until notified, and observes background Builder effort updates", async () => {
    vi.useFakeTimers();
    try {
      let nowMs = 1_000_000;
      const store = new SessionStore({ badgeThrottleMs: 0, activeEmitIntervalMs: 0, now: () => nowMs });
      const ordinary = sid("gate-ordinary");
      const planner = plannerSid("gate-planner");
      const builder = builderSid("gate-builder");
      const orchConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true, builderIdleTtlSeconds: 300 };

      store.upsertSession({ ...createSessionState(ordinary, absPath("/workspace/gate")), status: "idle" });
      store.upsertSession({
        ...createSessionState(planner, absPath("/workspace/gate")),
        role: "planner",
        modelId: "gemini-4-neon",
        status: "idle",
        lastActivityAt: nowMs,
      });
      store.upsertSession({
        ...createSessionState(builder, absPath("/workspace/gate")),
        role: "builder",
        parentSessionId: planner,
        modelId: "gemini-4-helium",
        thoughtLevel: "low",
        status: "idle",
        lastActivityAt: nowMs,
      });
      store.setActiveSession(ordinary);

      const builderRecord: BuilderRecord = {
        turns: 0,
        consecutiveFailures: 0,
        sessionId: builder,
        parentSessionId: planner,
        lastActivityAt: nowMs,
        cold: false,
        active: false,
        modelId: "gemini-4-helium",
        effort: "low",
      };
      const builders = new Map([[builder, builderRecord]]);

      const { client, server } = createConnectedClient({}, { store, orchestratorConfig: orchConfig, now: () => nowMs });
      const orchestrator = client.orchestrator;
      const taskListeners = new Set<Parameters<typeof orchestrator.onBackgroundTaskEvent>[0]>();
      const bridgeListeners = new Set<Parameters<typeof orchestrator.onBridgeEvent>[0]>();
      const badgeListeners = trackStoreListeners(store, "subscribeBadges");
      const activityListeners = trackStoreListeners(store, "subscribeActivity");
      const metaListeners = trackStoreListeners(store, "subscribeLocalMeta");
      vi.spyOn(orchestrator, "getBuildersForParent").mockImplementation((id) =>
        id === planner ? [builderRecord] : [],
      );
      vi.spyOn(orchestrator, "getBuilderWarmRemainingSeconds").mockImplementation((id) =>
        computeBuilderWarmRemainingSeconds(store, builders, orchConfig, () => nowMs, id),
      );
      vi.spyOn(orchestrator, "onBackgroundTaskEvent").mockImplementation((listener) => {
        taskListeners.add(listener);
        return () => taskListeners.delete(listener);
      });
      vi.spyOn(orchestrator, "onBridgeEvent").mockImplementation((listener) => {
        bridgeListeners.add(listener);
        return () => bridgeListeners.delete(listener);
      });

      const latest: {
        activity: ActiveSessionActivity | null;
        orch: ReturnType<typeof useOrchestratorFooterStatus>;
      } = {
        activity: null,
        orch: undefined,
      };
      let renders = 0;

      function Probe({ tick }: { tick: number }): React.JSX.Element {
        void tick;
        renders += 1;
        latest.activity = useActiveSessionActivity(store, orchestrator);
        latest.orch = useOrchestratorFooterStatus(store, orchestrator, orchConfig);
        return React.createElement(Box);
      }

      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(React.createElement(Probe, { tick: 0 }));
      });

      expect(badgeListeners.size).toBe(0);
      expect(activityListeners.size).toBe(0);
      expect(metaListeners.size).toBe(0);
      expect(taskListeners.size).toBe(0);
      expect(bridgeListeners.size).toBe(0);
      expect(latest.orch).toBeUndefined();

      await act(async () => {
        store.setActiveSession(planner);
      });
      expect(badgeListeners.size).toBeGreaterThan(0);
      expect(activityListeners.size).toBeGreaterThan(0);
      expect(metaListeners.size).toBeGreaterThan(0);
      expect(taskListeners.size).toBeGreaterThan(0);
      expect(bridgeListeners.size).toBeGreaterThan(0);
      expect(latest.activity?.liveBuilders[0]?.remainingSeconds).toBe(270);
      expect(latest.orch?.cacheStatus).toBe("warm");

      const activityInitial = latest.activity;
      const orchInitial = latest.orch;
      nowMs += 1_000;
      await act(async () => {
        inst.rerender(React.createElement(Probe, { tick: 1 }));
      });
      expect(latest.activity).toBe(activityInitial);
      expect(latest.activity?.liveBuilders[0]?.remainingSeconds).toBe(270);
      expect(latest.orch).toBe(orchInitial);
      expect(latest.orch?.cacheStatus).toBe("warm");

      await act(async () => {
        store.beginTurn(planner, "stream without visible ttl change");
      });
      const activityAfterTurnStart = latest.activity;
      const rendersAfterTurnStart = renders;
      nowMs += 1_000;
      await act(async () => {
        store.applySessionUpdate(planner, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        });
      });
      expect(latest.activity).toBe(activityAfterTurnStart);
      expect(renders).toBe(rendersAfterTurnStart);

      nowMs += 28_000;
      await act(async () => {
        inst.rerender(React.createElement(Probe, { tick: 2 }));
      });
      expect(latest.activity).toBe(activityAfterTurnStart);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(latest.activity?.liveBuilders[0]?.remainingSeconds).toBe(240);
      expect(formatRemainingTtl(latest.activity!.liveBuilders[0]!.remainingSeconds, false)).toBe("4m left");

      const orchBeforeExpiring = latest.orch;
      const plannerBase = store.getSession(planner)!.lastActivityAt!;
      nowMs = plannerBase + 210_000;
      await act(async () => {
        inst.rerender(React.createElement(Probe, { tick: 3 }));
      });
      expect(latest.orch).toBe(orchBeforeExpiring);
      expect(latest.orch?.cacheStatus).toBe("warm");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest.orch?.cacheStatus).toBe("expiring");

      nowMs = plannerBase + 270_000;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(latest.orch?.cacheStatus).toBe("cold");

      await act(async () => {
        store.applyConfig(builder, { thoughtLevel: "high" });
      });
      expect(latest.activity?.liveBuilders[0]?.effort).toBe("high");

      await act(async () => {
        store.setActiveSession(ordinary);
      });
      expect(badgeListeners.size).toBe(0);
      expect(activityListeners.size).toBe(0);
      expect(metaListeners.size).toBe(0);
      expect(taskListeners.size).toBe(0);
      expect(bridgeListeners.size).toBe(0);

      await act(async () => {
        inst.unmount();
      });
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("memoizes user prompt and dock tool derivations by input reference across text deltas", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0, activeEmitIntervalMs: 0 });
    const s1 = sid("memo-1");
    store.upsertSession(createSessionState(s1, absPath("/workspace/memo")));
    store.setActiveSession(s1);
    store.beginTurn(s1, "Initial prompt");
    store.applySessionUpdate(s1, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "read_file",
      status: "in_progress",
    });

    const active = store.getActiveSession()!;
    let entryIterations = 0;
    const origEntriesIter = active.entries[Symbol.iterator].bind(active.entries);
    Object.defineProperty(active.entries, Symbol.iterator, {
      value: () => {
        entryIterations += 1;
        return origEntriesIter();
      },
    });
    let toolFilterCalls = 0;
    const rawTools = active.activeTurn!.toolCalls;
    const origFilter = rawTools.filter.bind(rawTools);
    Object.defineProperty(rawTools, "filter", {
      value: (predicate: Parameters<typeof rawTools.filter>[0]) => {
        toolFilterCalls += 1;
        return origFilter(predicate);
      },
    });

    let prompts: ActiveSessionUserPrompts | null = null;
    let activity: ActiveSessionActivity | null = null;
    function Probe(): React.JSX.Element {
      prompts = useActiveSessionUserPrompts(store);
      activity = useActiveSessionActivity(store);
      return React.createElement(Box);
    }

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(React.createElement(Probe));
    });
    const promptsAfterMount = prompts;
    const activityAfterMount = activity;
    const entryIterationsAfterMount = entryIterations;
    const toolFilterCallsAfterMount = toolFilterCalls;

    await act(async () => {
      for (let i = 0; i < 6; i += 1) {
        store.applySessionUpdate(s1, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `chunk-${i} ` },
        });
      }
    });

    expect(prompts).toBe(promptsAfterMount);
    expect(activity).toBe(activityAfterMount);
    expect(entryIterations).toBe(entryIterationsAfterMount);
    expect(toolFilterCalls).toBe(toolFilterCallsAfterMount);

    await act(async () => {
      inst.unmount();
    });
    store.dispose();
  });
});
