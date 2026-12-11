import chalk from "chalk";
import { render as inkRender } from "ink";
import { cleanup, render } from "ink-testing-library";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import stringWidth from "string-width";
import React from "react";
import { act } from "react";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import { resolveModelSpec } from "../../src/domain/models.js";
import { type QuotaManager, type QuotaViewState, type QuotaBucket } from "../../src/acp/quota.js";
import { parseAutoCompactOverride, resolveAutoCompactWindow } from "../../src/store/auto-compact.js";
import {
  formatAutoCompactLine,
  formatModelWindow,
  formatTokenCount,
} from "../../src/ui/token-format.js";
import type { LocalConfig, LocalConfigStore } from "../../src/store/local-config.js";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import {
  type BadgeSummary,
  type SessionState,
  type TranscriptEntry,
  type TaskStep,
  type ToolCallRecord,
} from "../../src/types/acp.js";
import { ActivityDock, activityDockRows } from "../../src/ui/ActivityDock.js";
import { buildOrchestratorFooterStatus } from "../../src/ui/orchestrator-display.js";
import { SubagentStrip } from "../../src/ui/SubagentStrip.js";
import { newSessionDefaultsFromConfig } from "../../src/ui/new-session.js";
import { DEFAULT_ORCHESTRATOR_CONFIG } from "../../src/store/local-config.js";
import { App, type AcpClientLike, type AppProps } from "../../src/ui/App.js";
import { PromptInput } from "../../src/ui/PromptInput.js";
import { useLocalConfig } from "../../src/ui/app/use-local-config.js";
import { useSessionActions } from "../../src/ui/app/use-session-actions.js";
import { truncateCells, wrapCells } from "../../src/ui/text-layout.js";
import { supportsTruecolor } from "../../src/ui/terminal.js";
import {
  resolveColorMode,
  resolveModelTheme,
  scaleEffortHex,
} from "../../src/ui/theme.js";
import { buildOccupancyGrid, type GridCell, ContextPanel } from "../../src/ui/ContextPanel.js";
import {
  computeFullHeaderRows,
  formatWorkspaceFolderName,
  Header,
  HEADER_COMPACT_ROWS,
  MIN_CHAT_ROWS,
} from "../../src/ui/Header.js";
import {
  MODEL_BIG_ART,
  MODEL_BIG_COLS,
  MODEL_BIG_ROWS,
  MODEL_NORMAL_COLS,
  MODEL_NORMAL_ROWS,
  MODEL_SMALL_COLS,
  MODEL_SMALL_ROWS,
  getModelBigArtLines,
  resolveModelArtKey,
  type ModelArtKey,
} from "../../src/mascot/model-art.generated.js";
import { ModelArt, resolveModelTileSpec } from "../../src/mascot/ModelArt.js";
import { AnimationClock } from "../../src/ui/animation-clock.js";
import { ThemeProvider } from "../../src/ui/theme.js";
import { formatModeDisplay, formatStatusLineContext, Footer, planFooter } from "../../src/ui/Footer.js";
import { Welcome } from "../../src/ui/Welcome.js";
import { stripVTControlCharacters } from "node:util";
import { Box, Text } from "ink";
import { useCtrlCExit } from "../../src/ui/app/use-ctrl-c-exit.js";
import { TaskChecklist } from "../../src/ui/TaskChecklist.js";
import {
  FOOTER_ROWS,
  MIN_MODAL_DETAIL_ROWS,
  MIN_PERMISSION_DETAIL_ROWS,
  PROMPT_ROWS,
  permissionModalRows,
  useLayoutBudget,
} from "../../src/ui/app/use-layout-budget.js";
import {
  QUOTA_STALE_MS,
  formatResetTime,
  formatQuotaBar,
  formatStatusLineQuota,
  formatAgentsGeminiQuotaLine,
  formatUpdatedAgo,
} from "../../src/ui/quota-format.js";
import {
  contextLevel,
  contextLevelColor,
  usageColor,
  type ContextLevel,
} from "../../src/ui/usage-color.js";
import {
  adjustScrollWindow,
  formatSingleLineDescription,
  resolvePickerChromeLayout,
} from "../../src/ui/slash-menu-layout.js";
import { assistantEntry } from "../helpers/entries.js";
import { createConnectedClient, defaultSessionNewPayload } from "../helpers/fake-agy.js";
import { flushMicrotasks, renderTty, waitForFrame, type RenderedTty } from "../helpers/ui.js";
import { useAttention } from "../../src/ui/app/use-attention.js";

// ---- overlays in a 12-row terminal ----
const ROWS = 12;

describe("tight terminals (real <App /> over JSON-RPC)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function mount(
    rows = ROWS,
  ): Promise<RenderedTty & { sessionId: string; store: SessionStore }> {
    const { server, store, client } = createConnectedClient();
    await client.start();
    const sessionId = await client.createSession("/workspace/app");
    store.setActiveSession(sessionId);
    const tty = await renderTty(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: "/workspace/app",
      }),
      { columns: 100, rows },
    );
    cleanups.push(async () => {
      await tty.unmount();
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    return { ...tty, sessionId, store };
  }

  async function send(tty: RenderedTty, keys: string, waitMs = 120): Promise<void> {
    await act(async () => {
      tty.stdin.write(keys);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    });
  }

  function expectChromeVisible(frame: string): void {
    const lines = frame.replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(ROWS);
    expect(lines.at(-1)).toContain("Ctx:");
    expect(lines.slice(-4).some((line) => line.includes("> "))).toBe(true);
  }

  it("keeps the header pinned while PgUp/PgDn scroll a long chat", async () => {
    const tty = await mount(31);
    const { store } = tty;
    await act(async () => {
      for (let i = 1; i <= 20; i += 1) {
        store.beginTurn(tty.sessionId, `Message ${i}`);
        store.applySessionUpdate(tty.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Reply ${i}\nsecond line` },
        });
        store.completeTurn(tty.sessionId, "end_turn");
      }
    });
    await send(tty, "", 120);
    const first = tty.getLastFrame().split("\n");
    const headerTop = first[0];
    expect(first.slice(0, 6).join("\n")).toContain("Supergravity");
    expect(first.join("\n")).toContain("Reply 20");
    expect(first.join("\n")).not.toContain("Message 1\n");

    for (let i = 0; i < 6; i += 1) await send(tty, "\u001b[5~", 30);
    const up = tty.getLastFrame().split("\n");
    expect(up[0]).toBe(headerTop);
    expect(up.slice(0, 6).join("\n")).toContain("Supergravity");
    expect(up.join("\n")).toMatch(/Message 1\b/);

    for (let i = 0; i < 6; i += 1) await send(tty, "\u001b[6~", 30);
    const down = tty.getLastFrame().split("\n");
    expect(down[0]).toBe(headerTop);
    expect(down.join("\n")).toContain("Reply 20");
  });

  it.each([
    ["/model", "Select Model"],
    ["/effort", "Effort — Gemini 4 Neon"],
    ["/color", "Select session color"],
    ["/mode", "Select Mode"],
    ["/permissions-mode", "Select Mode"],
    ["/context", "Context Usage"],
    ["/config", "Status  Config  Usage  Stats"],
    ["/usage", "Account quota"],
  ])("%s keeps the prompt and status line on screen", async (command, title) => {
    const tty = await mount();
    await send(tty, command, 20);
    await send(tty, "\r");
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes(title));
    expectChromeVisible(frame);
    expect(frame).toContain(title);
  });
});

// ---- pure layout math ----
describe("pure layout math", () => {
  it("adjustScrollWindow keeps the active row visible with minimal movement", () => {
    for (let total = 0; total <= 25; total += 1) {
      for (let maxVisible = 1; maxVisible <= 9; maxVisible += 1) {
        const maxStart = Math.max(0, total - maxVisible);
        for (let prev = -2; prev <= total + 2; prev += 1) {
          for (let active = 0; active < Math.max(total, 1); active += 1) {
            const start = adjustScrollWindow(prev, active, total, maxVisible);
            expect(start).toBeGreaterThanOrEqual(0);
            expect(start).toBeLessThanOrEqual(maxStart);
            if (total > maxVisible) {
              expect(active).toBeGreaterThanOrEqual(start);
              expect(active).toBeLessThan(start + maxVisible);
              const clamped = Math.max(0, Math.min(prev, maxStart));
              if (active >= clamped && active < clamped + maxVisible) expect(start).toBe(clamped);
            } else {
              expect(start).toBe(0);
            }
          }
        }
      }
    }
  });

  it("collapses whitespace before truncating a single-line description", () => {
    expect(formatSingleLineDescription("Line 1\n  Line 2\tLine 3", 14)).toBe("Line 1 Line 2…");
  });

  it("guards NaN and non-finite inputs in resolvePickerChromeLayout", () => {
    const nanFallback = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: Number.NaN,
    });
    expect(Number.isFinite(nanFallback.maxVisibleItems)).toBe(true);
    expect(nanFallback.maxVisibleItems).toBeGreaterThanOrEqual(1);
    expect(nanFallback.showBorder).toBe(true);

    const nanBudget = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: 6,
      maxHeightRows: Number.NaN,
      hasFooter: true,
    });
    expect(nanBudget).toEqual({
      showBorder: true,
      showTitle: true,
      showListSpacer: true,
      showFooterSpacer: true,
      showFooter: true,
      combineIndicators: false,
      showIndicators: true,
      maxVisibleItems: 6,
    });

    const infBudget = resolvePickerChromeLayout({
      itemCount: 10,
      fallbackMaxVisible: Number.POSITIVE_INFINITY,
      maxHeightRows: Number.POSITIVE_INFINITY,
    });
    expect(Number.isFinite(infBudget.maxVisibleItems)).toBe(true);
    expect(infBudget.maxVisibleItems).toBeGreaterThanOrEqual(1);
    expect(infBudget.showBorder).toBe(true);
  });
});

describe("useLayoutBudget invariants over a terminal grid", () => {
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
    for (let rows = 4; rows <= 60; rows += 1)
      for (const columns of [40, 80])
        for (const hasMessages of [false, true])
          for (const hasOverlay of [false, true])
            for (const hasError of [false, true])
              for (const headerScrollsWithChat of [false, true])
                for (const pendingPermission of [
                  null,
                  permission(2),
                  permission(4, "x ".repeat(120)),
                ])
                  for (const dockWantedRows of [0, 30])
                    for (const bannerRows of [0, 3, 5])
                      yield {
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
                        ...(pendingPermission && !hasOverlay
                          ? { permissionDetailLineCount: 12 }
                          : {}),
                      };
  };

  it("never overcommits rows, starves the chat, or hides the permission details", () => {
    let cases = 0;
    for (const input of grid()) {
      cases += 1;
      const b = useLayoutBudget(input);
      const modalShown =
        input.pendingPermission !== null && input.permissionDetailLineCount !== undefined;
      if (input.rows < PROMPT_ROWS + FOOTER_ROWS + 1 || !modalShown) {
        expect(b.tooSmall).toBe(input.rows < PROMPT_ROWS + FOOTER_ROWS + 1);
      }
      if (b.tooSmall) continue;
      const bannerRows =
        input.bannerRows === 0
          ? 0
          : b.bannerForm === "full"
            ? input.bannerRows
            : 1;
      const free =
        input.rows - b.headerRows - bannerRows - PROMPT_ROWS - FOOTER_ROWS;

      expect(free).toBeGreaterThanOrEqual(0);
      expect(b.promptMaxRows).toBeGreaterThanOrEqual(PROMPT_ROWS);
      expect(b.headerRows + bannerRows + b.promptMaxRows + FOOTER_ROWS).toBeLessThanOrEqual(
        input.rows,
      );
      expect(b.overlayBudgetRows).toBeGreaterThanOrEqual(1);
      expect(b.permissionDetailRows).toBeGreaterThanOrEqual(0);
      if (modalShown && input.permissionDetailLineCount! > 0) {
        // What is being approved is never hidden: the details keep their minimum.
        expect(b.permissionDetailRows).toBeGreaterThanOrEqual(
          Math.min(MIN_PERMISSION_DETAIL_ROWS, input.permissionDetailLineCount!),
        );
      }
      if (modalShown) {
        // The whole modal fits beside the chrome: no option is ever cut off.
        expect(
          permissionModalRows(
            input.pendingPermission!,
            input.permissionDetailLineCount!,
            b.permissionDetailRows,
            input.columns,
            b.permissionShowToolName,
          ),
        ).toBeLessThanOrEqual(free);
      }
      expect(b.dockMaxRows).toBeGreaterThanOrEqual(0);
      expect(b.dockMaxRows).toBeLessThanOrEqual(input.dockWantedRows);
      // The header mascot only shows in a chat, with room, and never over an approval.
      if (b.showHeaderMascot) {
        expect(b.headerMode).toBe("full");
        expect(input.pendingPermission).toBeNull();
        expect(input.hasMessages).toBe(true);
      }
      // A full pinned header in a chat always leaves MIN_CHAT_ROWS for the transcript.
      if (
        b.headerMode === "full" &&
        input.hasMessages &&
        !input.headerScrollsWithChat
      ) {
        expect(free).toBeGreaterThanOrEqual(MIN_CHAT_ROWS);
      }
      // A full pinned header next to an overlay still leaves the picker 9 rows.
      if (
        b.headerMode === "full" &&
        input.hasOverlay &&
        !input.headerScrollsWithChat
      ) {
        expect(free).toBeGreaterThanOrEqual(9);
      }
      // Above the one-line header, an approval keeps its minimum detail rows.
      if (
        input.pendingPermission !== null &&
        !input.headerScrollsWithChat &&
        (b.headerMode === "full" || b.headerMode === "compact")
      ) {
        expect(b.permissionDetailRows).toBeGreaterThanOrEqual(
          MIN_MODAL_DETAIL_ROWS,
        );
      }
      if (input.pendingPermission === null) {
        // Pickers keep the dock at 0; otherwise the dock always leaves 3 chat rows.
        if (input.hasOverlay) expect(b.dockMaxRows).toBe(0);
        else if (b.dockMaxRows > 0)
          expect(free - b.dockMaxRows).toBeGreaterThanOrEqual(3);
      } else if (
        input.permissionDetailLineCount !== undefined &&
        b.dockMaxRows > 0
      ) {
        // Under the permission modal the dock only gets rows the modal leaves free.
        const modal = permissionModalRows(
          input.pendingPermission,
          input.permissionDetailLineCount,
          b.permissionDetailRows,
          input.columns,
        );
        expect(modal + b.dockMaxRows).toBeLessThanOrEqual(free);
      }
    }
    expect(cases).toBeGreaterThan(10_000);
  });

  it("a prompt and dropdown within promptMaxRows never change the header", () => {
    for (const input of grid()) {
      const resting = useLayoutBudget(input);
      if (resting.tooSmall) continue;
      for (const promptRows of new Set([PROMPT_ROWS + 1, resting.promptMaxRows])) {
        const open = useLayoutBudget({ ...input, promptRows });
        expect(open.headerMode).toBe(resting.headerMode);
        expect(open.bannerForm).toBe(resting.bannerForm);
        expect(open.promptMaxRows).toBe(resting.promptMaxRows);
      }
    }
  });

  it("a taller terminal never gets a smaller header", () => {
    const rank = { hidden: 0, line: 1, compact: 2, full: 3 } as const;
    for (const hasOverlay of [false, true])
      for (const hasMessages of [false, true])
        for (const pendingPermission of [null, permission(3)])
          for (const bannerRows of [0, 3, 5]) {
            const best = new Map<number, number>();
            for (let rows = 4; rows <= 80; rows += 1)
              for (const promptRows of [3, 6, 12]) {
                const { headerMode } = useLayoutBudget({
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
                expect(rank[headerMode]).toBeGreaterThanOrEqual(
                  best.get(promptRows) ?? -1,
                );
                best.set(promptRows, rank[headerMode]);
              }
          }
  });
});

// ---- layout ----
function layoutSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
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
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => "s-fork"),
    addDirectory: vi.fn(async () => {}),
  };
}

function makeLongEntries(count: number): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (let i = 1; i <= count; i += 1) {
    const text = `Message line ${i}\nSecond line of message ${i}`;
    entries.push(
      i % 2 === 1
        ? { id: `e-${i}`, role: "user", text, toolCalls: [], blocks: [] }
        : assistantEntry({ id: `e-${i}`, text }),
    );
  }
  return entries;
}

describe("fixed chrome layout (#31c)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("keeps header, full 3-row prompt box borders, and status line intact in a long chat", async () => {
    const store = new SessionStore();
    store.upsertSession(layoutSession({ entries: makeLongEntries(30) }));
    store.setActiveSession("s-1");

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: layoutClient(),
          workspaceRoot: "/workspace/app",
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    const lines = frame.split("\n");
    expect(lines.length).toBeLessThanOrEqual(24);

    const n = lines.length;
    const statusLine = lines[n - 1] ?? "";
    const promptBottom = lines[n - 2] ?? "";
    const promptMiddle = lines[n - 3] ?? "";
    const promptTop = lines[n - 4] ?? "";
    expect(statusLine).not.toContain("Turn:");
    expect(statusLine).toContain("Ctx:");
    expect(statusLine).toContain("? for shortcuts");
    expect(statusLine).not.toContain("← sessions");
    expect(statusLine).toContain("▸ default");
    expect(statusLine).not.toContain("default permissions");
    expect(promptTop).toMatch(/^╭─+╮$/);
    expect(promptMiddle).toContain("> ");
    expect(promptMiddle).toContain("/commands to see available commands");
    expect(promptBottom).toMatch(/^╰─+╯$/);
  });
});

describe("Footer rotating hint (#43)", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      cleanup();
    });
  });

  it("pins the checklist above the prompt, hides update_steps pills and keeps the footer at 24 rows", async () => {
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      layoutSession({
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
    );
    store.setActiveSession("s-1");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(App, {
          store,
          client: layoutClient(),
          workspaceRoot: "/workspace/app",
        }),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    expect(frame).toContain("1/3 steps · Working");
    expect(frame).toContain("⠋ beta");
    expect(frame).not.toContain("Run update_steps");
  });

  it("keeps full untruncated permission title and prompt row visible at 50x16", async () => {
    const { PassThrough } = await import("node:stream");
    const { render: inkRender } = await import("ink");
    const longTitle =
      "Approve running a very long diagnostic shell command that wraps across multiple rows in narrow terminals";
    const store = new SessionStore({ badgeThrottleMs: 0 });
    store.upsertSession(
      layoutSession({
        status: "waiting_approval",
        entries: makeLongEntries(4),
        pendingPermission: {
          sessionId: "s-1",
          toolCallId: "p-long",
          title: longTitle,
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      }),
    );
    store.setActiveSession("s-1");
    const stdout = Object.assign(new PassThrough(), {
      isTTY: true,
      columns: 50,
      rows: 16,
    });
    let written = "";
    stdout.on("data", (c: Buffer) => {
      written += c.toString();
    });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => stdin,
      ref: () => stdin,
      unref: () => stdin,
    });
    const inst = inkRender(
      React.createElement(App, {
        store,
        client: layoutClient(),
        workspaceRoot: "/workspace/app",
      }),
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
        exitOnCtrlC: false,
        interactive: true,
      },
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    inst.unmount();
    // eslint-disable-next-line no-control-regex
    const lastFrame = written
      .slice(written.lastIndexOf("\u001b[1;1H\u001b[J"))
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
    expect(lastFrame.split("\n").length).toBeLessThanOrEqual(16);
    const collapsed = lastFrame.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
    expect(collapsed).toContain(longTitle);
    expect(lastFrame).toContain("/commands to see available commands");
  });
});

// ---- task-checklist ----
const eight: TaskStep[] = Array.from({ length: 8 }, (_, i) => ({
  title: `s${i + 1}`,
  status: i < 6 ? "done" : i === 6 ? "in_progress" : "pending",
}));

async function checklistFrame(node: React.JSX.Element): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(node);
  });
  return inst.lastFrame() ?? "";
}

describe("TaskChecklist", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("collapses earlier steps: 8 steps at maxRows 4", async () => {
    const out = await checklistFrame(<TaskChecklist maxRows={4} steps={eight} />);
    expect(out.split("\n")).toEqual([
      "▎ Tasks  ━━━━━━╺━  6/8 steps",
      "▎ ⋮ 6 earlier",
      "▎ ◌ s7",
      "▎ ○ s8",
    ]);
  });

  it("keeps the in-progress step visible even when it does not fit", async () => {
    const out = await checklistFrame(<TaskChecklist maxRows={2} steps={eight} />);
    expect(out.split("\n")).toEqual([
      "▎ Tasks  ━━━━━━╺━  6/8 steps · +7 hidden",
      "▎ ◌ s7",
    ]);
  });

  it("indicates omitted steps at maxRows 2 and maxRows 3", async () => {
    const five: TaskStep[] = Array.from({ length: 5 }, (_, i) => ({
      title: `step-${i + 1}`,
      status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending",
    }));
    const out2 = await checklistFrame(<TaskChecklist maxRows={2} steps={five} />);
    expect(out2.split("\n")).toEqual([
      "▎ Tasks  ━━━╺━━━━  2/5 steps · +4 hidden",
      "▎ ◌ step-3",
    ]);

    const out3 = await checklistFrame(<TaskChecklist maxRows={3} steps={five} />);
    expect(out3.split("\n")).toEqual([
      "▎ Tasks  ━━━╺━━━━  2/5 steps",
      "▎ ⋮ 2 earlier · 2 more",
      "▎ ◌ step-3",
    ]);
  });
});

describe("TaskChecklist row cap", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("collapses trailing pending steps: 20 steps, active at index 1, maxRows 6", async () => {
    const steps: TaskStep[] = Array.from({ length: 20 }, (_, i) => ({
      title: `p${i}`,
      status: i === 0 ? "done" : i === 1 ? "in_progress" : "pending",
    }));
    const lines = (await checklistFrame(<TaskChecklist maxRows={6} steps={steps} />)).split("\n");
    expect(lines).toEqual([
      "▎ Tasks  ━━━━━━━━  1/20 steps",
      "▎ ⋮ 1 earlier",
      "▎ ◌ p1",
      "▎ ○ p2",
      "▎ ○ p3",
      "▎ ⋮ 16 more",
    ]);
  });

  it("never exceeds maxRows and handles degenerate sizes", async () => {
    for (let rows = 1; rows <= 12; rows += 1) {
      const out = await checklistFrame(<TaskChecklist maxRows={rows} steps={eight} />);
      expect(out.split("\n").length).toBeLessThanOrEqual(rows);
      if (rows >= 2) expect(out).toContain("◌ s7");
    }
    expect(await checklistFrame(<TaskChecklist maxRows={0} steps={eight} />)).toBe("");
    expect((await checklistFrame(<TaskChecklist maxRows={1} steps={eight} />)).split("\n")).toEqual(
      ["▎ Tasks  ━━━━━━╺━  6/8 steps"],
    );
  });
});

// ---- activity-dock ----
const sub = (id: string, role: string, status: ToolCallRecord["status"]): ToolCallRecord => ({
  toolCallId: id,
  name: "invoke_subagent",
  title: "Run invoke_subagent",
  status,
  locations: [],
  subagent: { role },
});

const steps8: TaskStep[] = Array.from({ length: 8 }, (_, i) => ({
  title: `s${i + 1}`,
  status: i < 3 ? "done" : i === 3 ? "in_progress" : "pending",
}));

function dockSession(over: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "T",
    status: "working",
    modelId: "m",
    availableModels: [{ modelId: "m", name: "M" }],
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
    additionalDirectories: [],
    taskSteps: null,
    ...over,
  };
}

const turn = (calls: ToolCallRecord[]) =>
  assistantEntry({
    toolCalls: calls,
    blocks: calls.map((c) => ({
      kind: "tool_call" as const,
      toolCallId: c.toolCallId,
    })),
  });

async function dockFrame(node: React.JSX.Element): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(node);
  });
  return inst.lastFrame() ?? "";
}

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

describe("ActivityDock subagent strip", () => {
  it("shows one line per running subagent and hides when both complete", async () => {
    const running = dockSession({
      activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
    });
    const out = await dockFrame(<ActivityDock session={running} maxRows={6} />);
    expect(out.split("\n")).toEqual(["◇ Lister · working", "◇ Writer · working"]);

    const done = dockSession({
      activeTurn: turn([sub("a", "Lister", "completed"), sub("b", "Writer", "failed")]),
    });
    expect(await dockFrame(<ActivityDock session={done} maxRows={6} />)).toBe("");
  });

  it("collapses to one summary line when rows are short, hides at 0 rows", async () => {
    const s = dockSession({
      taskSteps: steps8,
      activeTurn: turn([sub("a", "A", "in_progress"), sub("b", "B", "in_progress")]),
    });
    expect(await dockFrame(<ActivityDock session={s} maxRows={2} />)).toBe(
      "Tasks 3/8 · 2 subagents",
    );
    expect(await dockFrame(<ActivityDock session={s} maxRows={0} />)).toBe("");
  });

  it("windows checklist and subagent strip when maxRows >= 3 instead of collapsing to summary", async () => {
    const s = dockSession({
      taskSteps: steps8.slice(0, 6),
      activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
    });
    const out = await dockFrame(<ActivityDock session={s} maxRows={5} />);
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(out).not.toBe("3/6 steps · 2 subagents");
    expect(out).toContain("3/6 steps");
    expect(out).toContain("◇ Lister · working");
    expect(out).toContain("◇ Writer · working");
  });

  it("renders failed, skipped, and cancelled step statuses without throwing", async () => {
    const mixed: TaskStep[] = [
      { title: "ok", status: "done" },
      { title: "bad", status: "failed" },
      { title: "skip", status: "skipped" },
      { title: "stop", status: "cancelled" },
      { title: "run", status: "in_progress" },
    ];
    const out = await checklistFrame(<TaskChecklist maxRows={10} steps={mixed} />);
    expect(out).toContain("1/5 steps");
    expect(out).toContain("✓ ok");
    expect(out).toContain("✗ bad");
    expect(out).toContain("– skip");
    expect(out).toContain("⊘ stop");
    expect(out).toContain("◌ run");
  });

  it("caps 25 steps on a 50x16 terminal within dockMaxRows and preserves DOCK_MIN_CHAT_ROWS", async () => {
    const steps25: TaskStep[] = Array.from({ length: 25 }, (_, i) => ({
      title: `Step ${i + 1}: very long task description that would wrap on 50 cols`,
      status: i < 10 ? "done" : i === 10 ? "in_progress" : "pending",
    }));
    const s = dockSession({ taskSteps: steps25 });
    const wanted = activityDockRows(s);
    const budget = useLayoutBudget({
      rows: 16,
      columns: 50,
      hasMessages: true,
      hasOverlay: false,
      hasError: false,
      mascotFitsWidth: false,
      pendingPermission: null,
      bannerRows: 0,
      headerScrollsWithChat: true,
      dockWantedRows: wanted,
    });
    // 16 total rows - 4 bottom chrome = 12 chatFreeRows; DOCK_MIN_CHAT_ROWS = 3 => dockMaxRows <= 9
    expect(budget.dockMaxRows).toBeLessThanOrEqual(9);
    expect(16 - 4 - budget.dockMaxRows).toBeGreaterThanOrEqual(3);

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<ActivityDock session={s} maxRows={budget.dockMaxRows} />);
    });
    const out = inst.lastFrame() ?? "";
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(budget.dockMaxRows);
    expect(out).toContain("10/25 steps");
    expect(out).toContain("Step 11");
  });

  it("renders SubagentStrip swarm checklist with header and keeps finished agents visible", async () => {
    const swarmCalls: ToolCallRecord[] = [
      {
        toolCallId: "sw-1",
        name: "swarm",
        title: "Run swarm",
        status: "completed",
        locations: [],
        subagent: { role: "worker-1" },
      },
      {
        toolCallId: "sw-2",
        name: "swarm",
        title: "Run swarm",
        status: "in_progress",
        locations: [],
        subagent: { role: "worker-2" },
      },
    ];
    const out = await dockFrame(<SubagentStrip toolCalls={swarmCalls} maxRows={6} />);
    expect(out).toContain("swarm 1/2 done");
    expect(out).toContain("worker-1");
    expect(out).toContain("worker-2");

    const dockOut = await dockFrame(
      <ActivityDock session={dockSession({ activeTurn: turn(swarmCalls) })} maxRows={6} />,
    );
    expect(dockOut).toContain("swarm 1/2 done");
    expect(dockOut).toContain("worker-1");
    expect(dockOut).toContain("worker-2");
  });
});

describe("dock budget under the permission modal (Review Focus 5)", () => {
  const perm = (n: number) =>
    ({
      sessionId: "s-1",
      toolCallId: "p",
      options: [
        { optionId: "a", name: "Allow", kind: "allow_once" },
        { optionId: "r", name: "Reject", kind: "reject_once" },
      ].slice(0, n),
    }) as NonNullable<SessionState["pendingPermission"]>;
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

  it("gives the dock only leftover rows, never stealing from the modal", () => {
    const b = useLayoutBudget({
      ...base,
      pendingPermission: perm(2),
      permissionDetailLineCount: 0,
    });
    // 12 - 4 chrome - modal(2 border + 1 title + 3 options + 1 key hint) = 1 left
    expect(b.dockMaxRows).toBe(1);
    const long = useLayoutBudget({
      ...base,
      pendingPermission: perm(2),
      permissionDetailLineCount: 40,
    });
    expect(long.dockMaxRows).toBe(0);
  });

  it("other overlays keep the dock at 0", () => {
    expect(useLayoutBudget({ ...base, pendingPermission: null }).dockMaxRows).toBe(0);
  });

  it("headerSize 'small' forces compactHeader on tall terminals while reserving exact permission modal rows", () => {
    const tall = useLayoutBudget({
      rows: 40,
      columns: 100,
      hasMessages: true,
      hasOverlay: false,
      hasError: false,
      mascotFitsWidth: true,
      pendingPermission: null,
      bannerRows: 0,
      headerScrollsWithChat: false,
      headerSize: "small",
    });
    expect(tall.headerMode).toBe("compact");
    expect(tall.showHeaderMascot).toBe(false);

    const permission = perm(2);
    const withPerm = useLayoutBudget({
      rows: 40,
      columns: 100,
      hasMessages: true,
      hasOverlay: true,
      hasError: false,
      mascotFitsWidth: true,
      pendingPermission: permission,
      bannerRows: 0,
      headerScrollsWithChat: false,
      headerSize: "small",
      dockWantedRows: 10,
      permissionDetailLineCount: 2,
    });
    expect(withPerm.headerMode).toBe("compact");
    // 40 rows - 3 (compact header) - 4 (bottom chrome overlay) = 33 chatFreeRows
    // permissionModalRows(perm(2), 2, detailRows, 100) = 2 + 1 + 0 + 3 + 3 = 9
    // leftover for dock = min(10, 33 - 9) = 10; permissionDetailRows >= 2 (no truncation)
    expect(withPerm.permissionDetailRows).toBeGreaterThanOrEqual(2);
    expect(withPerm.dockMaxRows).toBe(10);
  });
});

function dockClient(): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
    reloadSession: vi.fn(async () => {}),
    forkSession: vi.fn(async () => "s-fork"),
    addDirectory: vi.fn(async () => {}),
  };
}

const UNPINNED: LocalConfig = {
  quotaEnabled: true,
  stickyHeader: false,
  headerSize: "full",
  fileIcons: "unicode",
  chatDetail: "detailed",
  defaultMode: "auto",
};
const localConfigStore: LocalConfigStore = {
  get: () => UNPINNED,
  update: () => UNPINNED,
  setQuotaEnabled: () => UNPINNED,
  setDefaultEffort: () => UNPINNED,
  setDefaultModel: () => UNPINNED,
  setDefaultMode: () => UNPINNED,
  setStickyHeader: () => UNPINNED,
  setHeaderSize: () => UNPINNED,
  setFileIcons: () => UNPINNED,
  setChatDetail: () => UNPINNED,
  setAutoCompactOverride: () => UNPINNED,
};

/** Last frame Ink wrote (everything after the final cursor-home + clear). */
async function realRender(
  session: SessionState,
  rows: number,
  config: LocalConfigStore = localConfigStore,
): Promise<string> {
  const store = new SessionStore({ badgeThrottleMs: 0 });
  store.upsertSession(session);
  store.setActiveSession("s-1");
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 100,
    rows,
  });
  let written = "";
  stdout.on("data", (c: Buffer) => {
    written += c.toString();
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const inst = inkRender(
    React.createElement(App, {
      store,
      client: dockClient(),
      workspaceRoot: "/workspace/app",
      localConfigStore: config,
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
      interactive: true,
    },
  );
  await new Promise((r) => setTimeout(r, 200));
  inst.unmount();
  // eslint-disable-next-line no-control-regex
  const lastFrame = written.slice(written.lastIndexOf("\u001b[1;1H\u001b[J"));
  return lastFrame.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

describe("dock at 12 rows with a permission request (real render)", () => {
  const working = (permission: SessionState["pendingPermission"]) =>
    dockSession({
      status: "waiting_approval",
      taskSteps: steps8,
      activeTurn: turn([sub("a", "A", "in_progress"), sub("b", "B", "in_progress")]),
      pendingPermission: permission,
    });

  it("short request: full permission text, one-line dock, prompt visible", async () => {
    const out = await realRender(
      working({
        sessionId: "s-1",
        toolCallId: "p",
        title: "Allow it?",
        options: [
          { optionId: "a", name: "Allow once", kind: "allow_once" },
          { optionId: "r", name: "Reject", kind: "reject_once" },
        ],
      }),
      12,
    );
    const last = out;
    expect(last.split("\n").length).toBeLessThanOrEqual(12);
    expect(last).toContain("Allow it?");
    expect(last).toContain("Allow once");
    expect(last).toContain("Reject");
    expect(last).toContain("Tasks 3/8 · 2 subagents");
    expect(last).toContain("/commands to see available commands");
    expect(last).not.toContain("◇ A");
  });

  it("long request: no room for its command shows the too-small screen", async () => {
    const out = await realRender(
      working({
        sessionId: "s-1",
        toolCallId: "p",
        title: "Allow it?",
        name: "run_command",
        rawInput: {
          CommandLine: Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n"),
        },
        options: [
          { optionId: "a", name: "Allow once", kind: "allow_once" },
          { optionId: "r", name: "Reject", kind: "reject_once" },
        ],
      }),
      12,
    );
    const last = out;
    // The options never show without the command they approve.
    expect(last).toContain("Terminal too small");
    expect(last).not.toContain("Allow once");
    expect(last).not.toContain("3/8 steps");
  });
});

// ---- context-panel ----
function contextSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Context Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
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
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

const GLYPHS = { used: "█", threshold: "┆", free: "░" } as const;
const toLines = (grid: readonly (readonly GridCell[])[]): string[] =>
  grid.map((row) => row.map((cell) => GLYPHS[cell]).join(""));

describe("buildOccupancyGrid", () => {
  it("builds a default 20x3 (60-cell) grid proportional to occupancy", () => {
    const empty = toLines(buildOccupancyGrid(0, 1_000_000, 1_000_000));
    expect(empty).toHaveLength(3);
    expect(empty.every((row) => Array.from(row).length === 20)).toBe(true);
    expect(empty.join("")).toBe("░".repeat(60));

    const quarter = toLines(buildOccupancyGrid(250_000, 1_000_000, 1_000_000));
    expect(quarter).toHaveLength(3);
    const quarterChars = Array.from(quarter.join(""));
    expect(quarterChars.filter((c) => c === "█")).toHaveLength(15);
    expect(quarterChars.filter((c) => c === "░")).toHaveLength(45);
    expect(quarterChars.filter((c) => c === "┆")).toHaveLength(0);

    const full = toLines(buildOccupancyGrid(1_000_000, 1_000_000, 1_000_000));
    expect(full.join("")).toBe("█".repeat(60));
  });

  it("places a threshold marker (┆) when autoCompactWindow is distinct from 100% and omits it at 100%", () => {
    // 40% auto-compact threshold (400K / 1M), 25% used
    const withThreshold = toLines(buildOccupancyGrid(250_000, 1_000_000, 400_000));
    const chars = Array.from(withThreshold.join(""));
    expect(chars).toHaveLength(60);
    expect(chars.filter((c) => c === "█")).toHaveLength(15);
    expect(chars.filter((c) => c === "┆")).toHaveLength(1);
    expect(chars.indexOf("┆")).toBe(24);
    expect(chars.filter((c) => c === "░")).toHaveLength(44);

    // 200K model window with autoCompactWindow clamped to 200K (== 100%) -> no marker
    const noMarker = toLines(buildOccupancyGrid(50_000, 200_000, 200_000));
    expect(noMarker.join("")).not.toContain("┆");
  });

  it("supports compact 20x1 grid and guards invalid/zero sizes safely", () => {
    const compact = buildOccupancyGrid(500_000, 1_000_000, 1_000_000, 20, 1);
    expect(compact).toHaveLength(1);
    expect(toLines(compact)[0]).toBe("█".repeat(10) + "░".repeat(10));

    const zeroSize = buildOccupancyGrid(100, 0, 400_000);
    expect(zeroSize).toHaveLength(3);
    expect(toLines(zeroSize).join("")).toBe("░".repeat(60));
  });
});

describe("<ContextPanel />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders model name, occupancy grid, used/size %, free space tokens & %, and Auto-compact line without invented categories", async () => {
    const session = contextSession({
      contextUsage: { used: 300_000, size: 1_048_576 },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ContextPanel, {
          session,
          launchAutoCompact: null,
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Context Usage — Gemini 2.5 Pro");
    expect(frame).toContain("Esc Close");
    expect(frame).toContain("█");
    expect(frame).toContain("░");
    expect(frame).toContain("┆");
    expect(frame).toContain("300,000 / 1,048,576 tokens (28.6%)");
    expect(frame).toContain("Free: 748,576 tokens (71.4%)");
    expect(frame).toContain("75% of auto-compact (400k) · model window 1.0M");
    expect(frame).toContain("No completed turns yet");

    // Must never invent unexposed category breakdowns
    expect(frame).not.toMatch(/System prompt|MCP tools|Memory files|System tools/i);
  });

  it("respects launchAutoCompact with custom note and ignores invalid overrides", async () => {
    const session = contextSession({
      contextUsage: { used: 300_000, size: 1_048_576 },
    });

    let customInst!: ReturnType<typeof render>;
    await act(async () => {
      customInst = render(
        React.createElement(ContextPanel, {
          session,
          launchAutoCompact: parseAutoCompactOverride("600K"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const customFrame = customInst.lastFrame() ?? "";
    expect(customFrame).toContain("50% of auto-compact (600K)");
    expect(customFrame.toLowerCase()).toContain("custom");
    await act(async () => {
      customInst.unmount();
    });

    let invalidInst!: ReturnType<typeof render>;
    await act(async () => {
      invalidInst = render(
        React.createElement(ContextPanel, {
          session,
          launchAutoCompact: parseAutoCompactOverride("off"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const invalidFrame = invalidInst.lastFrame() ?? "";
    expect(invalidFrame).toContain("75% of auto-compact (400k)");
    expect(invalidFrame.toLowerCase()).not.toContain("custom");
    await act(async () => {
      invalidInst.unmount();
    });

    const pctSession = contextSession({
      contextUsage: { used: Math.round(1_048_576 * 0.4), size: 1_048_576 },
    });
    let pctInst!: ReturnType<typeof render>;
    await act(async () => {
      pctInst = render(
        React.createElement(ContextPanel, {
          session: pctSession,
          launchAutoCompact: parseAutoCompactOverride("80%"),
          columns: 80,
          onClose: vi.fn(),
        }),
      );
    });
    const pctFrame = pctInst.lastFrame() ?? "";
    expect(pctFrame).toContain("50% of auto-compact (80%)");
    expect(pctFrame.toLowerCase()).toContain("custom");
  });
});

// ---- quota-ui ----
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

describe("usageColor", () => {
  it("anchors the truecolor gradient and interpolates between stops", () => {
    expect(usageColor(0, "truecolor")).toBe("#3b82f6");
    expect(usageColor(100, "truecolor")).toBe("#ef4444");
    expect(usageColor(50, "truecolor")).not.toBe("#3b82f6");
    expect(usageColor(50, "truecolor")).not.toBe("#ef4444");
    expect(usageColor(50, "truecolor")).not.toBe(usageColor(51, "truecolor"));
  });

  it("uses 4 steps on ansi16, nothing without color, and treats NaN as 0", () => {
    const steps = [0, 30, 60, 100].map((p) => usageColor(p, "ansi16"));
    expect(new Set(steps).size).toBe(4);
    expect(usageColor(50, "none")).toBeUndefined();
    expect(usageColor(NaN, "ansi16")).toBe(usageColor(0, "ansi16"));
  });
});

describe("contextLevel", () => {
  it("steps at 25, 50 and 90 percent of the auto-compact window", () => {
    const levels = [0, 25, 26, 50, 51, 89, 90, 100].map((p) => contextLevel(p));
    expect(levels).toEqual([0, 0, 1, 1, 2, 2, 3, 3]);
  });

  it("treats a NaN or negative percent as calm", () => {
    expect(contextLevel(NaN)).toBe(0);
    expect(contextLevel(-5)).toBe(0);
  });

  it("gives each level a distinct color on truecolor and ansi16, and none without color", () => {
    const levels: ContextLevel[] = [0, 1, 2, 3];
    const truecolor = levels.map((l) => contextLevelColor(l, "truecolor"));
    const ansi16 = levels.map((l) => contextLevelColor(l, "ansi16"));
    expect(new Set(truecolor.slice(1)).size).toBe(3);
    expect(new Set(ansi16.slice(1)).size).toBe(3);
    expect(contextLevelColor(3, "none")).toBeUndefined();
  });
});

describe("formatAgentsGeminiQuotaLine", () => {
  it("formats single-bucket Gemini groups, reports the max percent, and dims stale snapshots", () => {
    const only5h = makeState({}, NOW);
    only5h.snapshot!.groups = [
      { name: "Gemini Models", buckets: [bucket("5h", 82, null)] },
    ];
    expect(formatAgentsGeminiQuotaLine(only5h, NOW)).toEqual({
      text: "Gemini · 5h 82% used",
      percent: 82,
      dim: false,
    });

    const staleWeeklyRed = makeState({}, NOW - QUOTA_STALE_MS - 1);
    staleWeeklyRed.snapshot!.groups = [
      { name: "Claude and GPT models", buckets: [bucket("5h", 10, null)] },
      {
        name: "Gemini Models",
        buckets: [bucket("5h", 12, null), bucket("weekly", 96, null)],
      },
    ];
    expect(formatAgentsGeminiQuotaLine(staleWeeklyRed, NOW)).toEqual({
      text: "Gemini · 5h 12% · Weekly 96% used",
      percent: 96,
      dim: true,
    });

    const emptyGemini = makeState({}, NOW);
    emptyGemini.snapshot!.groups = [{ name: "Gemini Models", buckets: [] }];
    expect(formatAgentsGeminiQuotaLine(emptyGemini, NOW)).toBeNull();
  });
});

describe("quota-format", () => {
  it("formatQuotaBar fills cells by % used, never full below 100 or empty above 0", () => {
    expect(formatQuotaBar(0, 10)).toEqual({
      filled: "",
      empty: "░".repeat(10),
    });
    expect(formatQuotaBar(100, 10)).toEqual({
      filled: "█".repeat(10),
      empty: "",
    });
    expect(formatQuotaBar(63, 10)).toEqual({
      filled: "█".repeat(6),
      empty: "░".repeat(4),
    });
    expect(formatQuotaBar(1, 10).filled).toBe("█");
    expect(formatQuotaBar(99.9, 10).empty).toBe("░");
    expect(formatQuotaBar(150, 4).filled).toBe("████");
    expect(formatQuotaBar(-5, 4).empty).toBe("░░░░");
  });

  it("formatStatusLineQuota shows only the active pool", () => {
    expect(
      formatStatusLineQuota(makeState(), {
        modelId: "gemini-4-neon-high",
        now: NOW,
      }),
    ).toEqual({
      text: "5h 2% used",
      percent: 2,
      dim: false,
    });
    expect(
      formatStatusLineQuota(makeState(), {
        modelId: "gemini-pro-orchestrator-neon",
        now: NOW,
      })?.text,
    ).toBe("5h 2% used");
    expect(
      formatStatusLineQuota(makeState(), {
        modelId: "claude-opus-5-5-medium",
        now: NOW,
      }),
    ).toEqual({ text: "5h 0% used", percent: 0, dim: false });
  });

  it("formatStatusLineQuota falls back to the highest-used pool", () => {
    expect(formatStatusLineQuota(makeState(), { now: NOW })?.text).toBe("5h 2% used");
    expect(formatStatusLineQuota(makeState(), { modelId: "mystery", now: NOW })?.text).toBe(
      "5h 2% used",
    );
    const s = makeState();
    s.snapshot!.groups[1]!.buckets[0] = bucket("5h", 50, null);
    expect(formatStatusLineQuota(s, { modelId: "", now: NOW })?.text).toBe("5h 50% used");
    expect(formatStatusLineQuota(s, { modelId: "mystery", now: NOW })?.text).toBe("5h 50% used");
  });

  it("formatStatusLineQuota weekly, percent, staleness", () => {
    const weekly = makeState();
    weekly.snapshot!.groups[0]!.buckets[1] = bucket("weekly", 85, iso(MIN * 90));
    expect(formatStatusLineQuota(weekly, { modelId: "gemini-x", now: NOW })).toEqual({
      text: "Weekly 85% used",
      percent: 85,
      dim: false,
    });
    weekly.snapshot!.groups[1]!.buckets[0] = bucket("5h", 95, iso(MIN));
    const red = formatStatusLineQuota(weekly, {
      modelId: "claude-x",
      now: NOW,
    });
    expect(red?.percent).toBe(95);
    expect(red?.text).toBe("5h 95% used");
    expect(
      formatStatusLineQuota(makeState({}, NOW - QUOTA_STALE_MS - 1), {
        now: NOW,
      })?.dim,
    ).toBe(true);
  });

  it("formatStatusLineQuota returns null when unavailable", () => {
    expect(formatStatusLineQuota(makeState({ enabled: false }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(makeState({ error: "too_old" }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(makeState({ snapshot: null }), { now: NOW })).toBeNull();
    expect(formatStatusLineQuota(null, { now: NOW })).toBeNull();
  });
});

describe("Footer narrow width", () => {
  afterEach(() => cleanup());

  it("drops quota and the shortcuts hint but keeps Ctx on a narrow terminal", () => {
    const make = (): React.JSX.Element => (
      <Footer
        modeId="default"
        availableModes={[]}
        modelId="gemini-4"
        contextUsage={{ used: 1000, size: 2000 }}
        launchAutoCompact={null}
        quotaState={makeState({}, Date.now())}
      />
    );
    const narrow = render(make());
    Object.defineProperty(narrow.stdout, "columns", { value: 40 });
    act(() => {
      narrow.rerender(make());
    });
    const frame = narrow.lastFrame() ?? "";
    expect(frame).toContain("Ctx: 1k / 2k");
    expect(frame).not.toContain("shortcuts");
    expect(frame).not.toContain("% used");
  });

  it("drops remote before quota and the hint when narrow", () => {
    const make = (): React.JSX.Element => (
      <Footer
        modeId="default"
        availableModes={[]}
        modelId="gemini-4"
        contextUsage={{ used: 42_000, size: 1_048_576 }}
        launchAutoCompact={parseAutoCompactOverride("1M")}
        quotaState={makeState({}, Date.now())}
        remoteActive={true}
      />
    );
    const wide = render(make());
    Object.defineProperty(wide.stdout, "columns", { value: 90, configurable: true });
    act(() => {
      wide.rerender(make());
    });
    const wideFrame = wide.lastFrame() ?? "";
    expect(wideFrame).toContain("Ctx: 42k / 1.0M");
    expect(wideFrame).toContain("? for shortcuts");
    expect(wideFrame).toContain("⇄ remote");
    expect(wideFrame).toContain("% used");

    Object.defineProperty(wide.stdout, "columns", { value: 62, configurable: true });
    act(() => {
      wide.rerender(make());
    });
    const tightFrame = wide.lastFrame() ?? "";
    expect(tightFrame).toContain("Ctx: 42k / 1.0M");
    expect(tightFrame).toContain("? for shortcuts");
    expect(tightFrame).not.toContain("⇄ remote");
    expect(tightFrame).toContain("% used");
  });

  it("does not render rotating slash-command hints", () => {
    vi.useFakeTimers();
    try {
      const inst = render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={{ used: 42_000, size: 1_048_576 }}
          launchAutoCompact={parseAutoCompactOverride("1M")}
        />,
      );
      const checkNoHints = (frame: string): void => {
        expect(frame).not.toContain("/usage · /quota");
        expect(frame).not.toContain("/model · /mode");
        expect(frame).not.toContain("Ctrl+C×2");
        expect(frame).not.toContain("← sessions");
      };
      checkNoHints(inst.lastFrame() ?? "");
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      checkNoHints(inst.lastFrame() ?? "");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Ctx in tokens using launchAutoCompact without '%' suffix and keeps severity colors", () => {
    let custom!: ReturnType<typeof render>;
    act(() => {
      custom = render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={{ used: 300_000, size: 1_048_576 }}
          launchAutoCompact={parseAutoCompactOverride("600K")}
        />,
      );
    });
    const customFrame = custom.lastFrame() ?? "";
    expect(customFrame).toContain("Ctx: 300k / 600k");
    expect(customFrame).not.toContain("%");

    let pct!: ReturnType<typeof render>;
    act(() => {
      pct = render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={{ used: Math.round(1_048_576 * 0.4), size: 1_048_576 }}
          launchAutoCompact={parseAutoCompactOverride("80%")}
        />,
      );
    });
    const pctFrame = pct.lastFrame() ?? "";
    expect(pctFrame).toContain("Ctx: 419k / 839k");
    expect(pctFrame).not.toContain("%");

    let noWindow!: ReturnType<typeof render>;
    act(() => {
      noWindow = render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={{ used: 42_000, size: 0 }}
          launchAutoCompact={null}
        />,
      );
    });
    expect(noWindow.lastFrame() ?? "").toContain("Ctx: 42k");
    expect(noWindow.lastFrame() ?? "").not.toContain("0k");

    expect(formatStatusLineContext(null, null)).toEqual({ text: "Ctx: —", level: 0 });
    expect(
      formatStatusLineContext({ used: 42_000, size: 1_048_576 }, parseAutoCompactOverride("1M")),
    ).toEqual({ text: "Ctx: 42k / 1.0M", level: 0 });
    expect(
      formatStatusLineContext({ used: 320_000, size: 1_048_576 }, null),
    ).toEqual({ text: "Ctx: 320k / 400k", level: 2 });
    expect(
      formatStatusLineContext({ used: 380_000, size: 1_048_576 }, null),
    ).toEqual({ text: "Ctx: 380k / 400k", level: 3 });
  });

  it("displays 'Esc to interrupt' on the left when isTurnRunning is true and no transient notice is active", () => {
    let running!: ReturnType<typeof render>;
    act(() => {
      running = render(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={null}
          launchAutoCompact={null}
          isTurnRunning={true}
        />,
      );
    });
    expect(running.lastFrame()).toContain("Esc to interrupt");

    act(() => {
      running.rerender(
        <Footer
          modeId="default"
          availableModes={[]}
          contextUsage={null}
          launchAutoCompact={null}
          isTurnRunning={true}
          notice="Interrupting…"
        />,
      );
    });
    expect(running.lastFrame()).toContain("Interrupting…");
    expect(running.lastFrame()).not.toContain("Esc to interrupt");
  });
});

describe("planFooter", () => {
  const base = {
    modeText: "▸▸ accept-edits",
    canCycle: true,
    hintText: "? for shortcuts",
    hintIsNotice: false,
    remoteText: null,
    usageText: "Gem 42%",
    ctxText: "Ctx: 12k / 400K",
  };

  it("drops the cycle hint, then usage, then the hint as the width shrinks, keeping mode and Ctx", () => {
    expect(planFooter({ ...base, columns: 120 })).toEqual({
      modeText: "▸▸ accept-edits",
      showMode: true,
      hintText: "? for shortcuts",
      showCycle: true,
      showHint: true,
      showAttention: false,
      showRemote: false,
      showUsage: true,
    });
    expect(planFooter({ ...base, columns: 80 })).toMatchObject({
      showCycle: false,
      showHint: true,
      showUsage: true,
    });
    expect(planFooter({ ...base, columns: 60 })).toMatchObject({
      showCycle: false,
      showUsage: false,
      showHint: true,
    });
    expect(planFooter({ ...base, columns: 30 })).toEqual({
      modeText: "▸▸ accept-…",
      showMode: true,
      hintText: "? for shortcuts",
      showCycle: false,
      showHint: false,
      showAttention: false,
      showRemote: false,
      showUsage: false,
    });
  });

  it("never drops a notice: it replaces the mode, truncated only if needed", () => {
    const notice = "Press Ctrl+C again to exit";
    const plan = planFooter({ ...base, hintText: notice, hintIsNotice: true, columns: 50 });
    expect(plan).toMatchObject({ showMode: false, showHint: true, hintText: notice });
    expect(plan.showUsage).toBe(false);
    const tight = planFooter({ ...base, hintText: notice, hintIsNotice: true, columns: 30 });
    expect(tight.showMode).toBe(false);
    expect(tight.showHint).toBe(true);
    expect(tight.hintText.endsWith("…")).toBe(true);
    expect(stringWidth(tight.hintText)).toBeLessThanOrEqual(30 - 4 - stringWidth(base.ctxText));
  });

  it("drops remote before usage", () => {
    const plan = planFooter({ ...base, remoteText: "⇄ remote", columns: 70 });
    expect(plan.showRemote).toBe(false);
    expect(plan.showUsage).toBe(true);
  });

  it("keeps background attention badge above hints, remote, and usage", () => {
    const plan = planFooter({
      ...base,
      attentionText: "◆ 1 needs approval",
      remoteText: "⇄ remote",
      columns: 60,
    });
    expect(plan.showAttention).toBe(true);
    expect(plan.showRemote).toBe(false);
    expect(plan.showUsage).toBe(false);
    expect(plan.showHint).toBe(false);

    const rendered = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <Footer
          modeId="auto"
          availableModes={[{ id: "auto", name: "Auto" }]}
          contextUsage={{ used: 1000, size: 100000 }}
          launchAutoCompact={null}
          backgroundAttention={{ needsApproval: 1, needsInput: 2 }}
          columns={90}
        />
      </ThemeProvider>,
    );
    expect(rendered.lastFrame() ?? "").toContain("◆ 1 needs approval");

    const inputOnly = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <Footer
          modeId="auto"
          availableModes={[{ id: "auto", name: "Auto" }]}
          contextUsage={{ used: 1000, size: 100000 }}
          launchAutoCompact={null}
          backgroundAttention={{ needsApproval: 0, needsInput: 2 }}
          columns={90}
        />
      </ThemeProvider>,
    );
    expect(inputOnly.lastFrame() ?? "").toContain("◈ 2 need input");
  });
});

describe("Footer in the real App at 30 columns", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("stays one row with the notice and Ctx after a Ctrl+C", async () => {
    const { server, store, client } = createConnectedClient();
    await client.start();
    const sessionId = await client.createSession("/workspace/app");
    store.setActiveSession(sessionId);
    const tty = await renderTty(
      React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      { columns: 30, rows: 20 },
    );
    await act(async () => {
      tty.stdin.write("\u0003");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const lines = tty.getLastFrame().replace(/\n$/, "").split("\n");
    const last = lines.at(-1) ?? "";
    expect(last).toContain("Ctx:");
    expect(last).toContain("Press Ctrl+C");
    expect(stringWidth(last)).toBeLessThanOrEqual(30);
    expect(lines.at(-2)).toMatch(/^╰/);
    await tty.unmount();
    await client.stop();
    expect(server.invariantErrors).toEqual([]);
  });
});

describe("model-art.generated", () => {
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

  it("resolveModelArtKey maps all 8 active agy acp model IDs (with or without effort suffix) and unknown IDs", () => {
    const cases: Array<[string, ModelArtKey]> = [
      ["gemini-4-neon", "neon"],
      ["gemini-4-neon-high", "neon"],
      ["gemini-4-carbon", "carbon"],
      ["gemini-4-carbon-xhigh", "carbon"],
      ["gemini-4-hydrogen", "hydrogen"],
      ["gemini-4-hydrogen-low", "hydrogen"],
      ["gemini-pro-orchestrator-neon", "orch-neon"],
      ["gemini-pro-orchestrator", "orch-carbon"],
      ["gemini-pro-orchestrator-argon", "orch-argon"],
      ["claude-opus-5-5", "opus"],
      ["claude-opus-5-5-max", "opus"],
      ["claude-sonnet-5-5", "sonnet"],
      ["claude-sonnet-5-5-medium", "sonnet"],
      ["unknown-model", "default"],
      ["", "default"],
    ];

    for (const [modelId, expected] of cases) {
      expect(resolveModelArtKey(modelId)).toBe(expected);
    }
  });

  it("MODEL_BIG_ART has 9-row static and 4-phase pulse frames for every key in truecolor and ansi256", () => {
    expect(MODEL_BIG_COLS).toBe(64);
    expect(MODEL_BIG_ROWS).toBe(9);
    expect(MODEL_NORMAL_COLS).toBe(11);
    expect(MODEL_NORMAL_ROWS).toBe(3);
    expect(MODEL_SMALL_COLS).toBe(5);
    expect(MODEL_SMALL_ROWS).toBe(2);

    const keys: ModelArtKey[] = [
      "neon",
      "carbon",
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
      const entry = MODEL_BIG_ART[key];
      expect(entry).toBeDefined();
      for (const mode of ["truecolor", "ansi256"] as const) {
        const staticLines = stripAnsi(entry.static[mode]).split("\n");
        expect(staticLines).toHaveLength(9);
        expect(entry.pulse[mode]).toHaveLength(4);
        for (const frame of entry.pulse[mode]) {
          expect(stripAnsi(frame).split("\n")).toHaveLength(9);
        }
      }
    }
  });
});

describe("ModelArt", () => {
  const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    cleanup();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it("size=\"small\" renders a 2-row, 5-col element tile", () => {
    const cases: Array<{ modelId: string; top: string; bottom: string }> = [
      { modelId: "gemini-4-neon", top: "10", bottom: "Ne" },
      { modelId: "gemini-pro-orchestrator-neon", top: "OR", bottom: "Ne" },
      { modelId: "claude-opus-5-5", top: "5.5", bottom: "Op" },
    ];

    for (const { modelId, top, bottom } of cases) {
      const { lastFrame } = render(
        <ThemeProvider modelId={modelId} colorMode="truecolor">
          <ModelArt modelId={modelId} state="idle" size="small" />
        </ThemeProvider>,
      );
      const lines = stripAnsi(lastFrame() ?? "").split("\n");
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(5);
      }
      expect(lines[0]).toContain(top);
      expect(lines[1]).toContain(bottom);
    }
  });

  it("size=\"normal\" renders a 3-row, 11-col periodic tile with rounded atomic mass", () => {
    const cases: Array<{
      modelId: string;
      top: string;
      mass: string;
      symbol: string;
      name: string;
    }> = [
      { modelId: "gemini-4-neon", top: "10", mass: "20.18", symbol: "Ne", name: "Neon" },
      { modelId: "gemini-4-hydrogen", top: "1", mass: "1.01", symbol: "H", name: "Hydrogen" },
      { modelId: "gemini-4-carbon", top: "6", mass: "12.01", symbol: "C", name: "Carbon" },
      { modelId: "gemini-4-argon", top: "18", mass: "39.95", symbol: "Ar", name: "Argon" },
      { modelId: "claude-opus-5-5", top: "5.5", mass: "CLD", symbol: "Op", name: "Opus" },
    ];

    for (const { modelId, top, mass, symbol, name } of cases) {
      const { lastFrame } = render(
        <ThemeProvider modelId={modelId} colorMode="truecolor">
          <ModelArt modelId={modelId} state="idle" size="normal" />
        </ThemeProvider>,
      );
      const lines = stripAnsi(lastFrame() ?? "").split("\n");
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(11);
      }
      expect(lines[0]).toContain(top);
      expect(lines[0]).toContain(mass);
      expect(lines[1]).toContain(symbol);
      expect(lines[2]).toContain(name);
    }
  });

  it("preserves ice-blue hue for Hydrogen at low effort and renders | rail in NO_COLOR mode", () => {
    const lowHydrogen = scaleEffortHex("#E2F1FF", "low");
    const r = parseInt(lowHydrogen.slice(1, 3), 16);
    const g = parseInt(lowHydrogen.slice(3, 5), 16);
    const b = parseInt(lowHydrogen.slice(5, 7), 16);
    expect(b).toBeGreaterThan(r);
    expect(b).toBeGreaterThan(g);

    const { lastFrame } = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ModelArt modelId="gemini-4-neon" state="idle" size="small" />
      </ThemeProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("\x1b[");
    expect(frame.split("\n")).toEqual(["|10", "|Ne"]);
  });

  it("size=\"big\" renders 9-row Big logo at >=64 cols, Normal at <64 cols, and plain symbol at <40 cols", () => {
    const big = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <ModelArt modelId="gemini-4-neon" state="idle" size="big" columns={64} />
      </ThemeProvider>,
    );
    const bigLines = stripAnsi(big.lastFrame() ?? "").split("\n");
    expect(bigLines).toHaveLength(9);

    const normalFallback = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <ModelArt modelId="gemini-4-neon" state="idle" size="big" columns={63} />
      </ThemeProvider>,
    );
    const normalLines = stripAnsi(normalFallback.lastFrame() ?? "").split("\n");
    expect(normalLines).toHaveLength(3);
    expect(normalLines[2]).toContain("Neon");

    const symbolFallback = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
        <ModelArt modelId="gemini-4-neon" state="idle" size="big" columns={39} />
      </ThemeProvider>,
    );
    const symbolText = stripAnsi(symbolFallback.lastFrame() ?? "").trim();
    expect(symbolText).toBe("Ne");
  });

  it("unknown modelId renders a safe fallback without throwing", () => {
    const spec = resolveModelTileSpec("future-model-9");
    expect(spec.small.top.length).toBeGreaterThan(0);
    expect(spec.normal.symbol.length).toBeGreaterThan(0);

    const { lastFrame } = render(
      <ThemeProvider modelId="future-model-9" colorMode="truecolor">
        <ModelArt modelId="future-model-9" state="idle" size="normal" />
      </ThemeProvider>,
    );
    const lines = stripAnsi(lastFrame() ?? "").split("\n");
    expect(lines).toHaveLength(3);
  });

  it("under colorMode=\"none\" (NO_COLOR=1), renders static output with no animation subscription", () => {
    const clock = new AnimationClock({ intervalMs: 60, enabled: true });
    const { lastFrame } = render(
      <ThemeProvider modelId="gemini-4-neon" colorMode="none">
        <ModelArt
          modelId="gemini-4-neon"
          effort="xhigh"
          state="working"
          size="big"
          columns={64}
          clock={clock}
        />
      </ThemeProvider>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/\x1b\[/);
    expect(clock.getSubscriberCount()).toBe(0);
  });

  it("during state=\"working\" with high/xhigh effort advances pulse frames, and clicking inside triggers a flicker burst", async () => {
    const clock = new AnimationClock({ intervalMs: 60, enabled: true });
    const working = render(
      <ThemeProvider modelId="gemini-4-neon" effort="xhigh" colorMode="truecolor">
        <ModelArt
          modelId="gemini-4-neon"
          effort="xhigh"
          state="working"
          size="big"
          columns={64}
          clock={clock}
        />
      </ThemeProvider>,
    );

    try {
      expect(clock.getSubscriberCount()).toBe(1);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 180));
      });
      expect(clock.getTick()).toBeGreaterThanOrEqual(2);
      expect(new Set(working.frames).size).toBeGreaterThanOrEqual(2);
    } finally {
      working.unmount();
    }

    // Idle state with mouseEnabled: no subscription until clicked inside bounds.
    const idleClock = new AnimationClock({ intervalMs: 60, enabled: true });
    const idleTty = await renderTty(
      <ThemeProvider modelId="gemini-4-neon" effort="high" colorMode="truecolor">
        <ModelArt
          modelId="gemini-4-neon"
          effort="high"
          state="idle"
          size="big"
          columns={64}
          mouseEnabled={true}
          clock={idleClock}
        />
      </ThemeProvider>,
      { columns: 80, rows: 15 },
    );
    cleanups.push(() => idleTty.unmount());

    expect(idleClock.getSubscriberCount()).toBe(0);
    await act(async () => {
      // SGR left-click at (x=5, y=3) inside the 64x9 box at top-left.
      idleTty.stdin.write("\x1b[<0;5;3M");
    });
    expect(idleClock.getSubscriberCount()).toBe(1);
  });
});

describe("<Header /> ModelArt integration", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("formatWorkspaceFolderName returns the workspace folder basename and handles edge cases", () => {
    expect(formatWorkspaceFolderName("/home/joao/Projects/Anti-friction")).toBe("Anti-friction");
    expect(formatWorkspaceFolderName("/home/joao/Projects/Anti-friction/")).toBe("Anti-friction");
    expect(formatWorkspaceFolderName("/")).toBe("/");
    expect(formatWorkspaceFolderName("")).toBe("");
  });

  it("full Header renders the Normal element tile (10 / Ne / Neon), basename only, no Mode/Thinking/hints, and computeFullHeaderRows(true, false) === 5", () => {
    expect(computeFullHeaderRows(true, false)).toBe(5);
    expect(computeFullHeaderRows(true, true)).toBe(6);
    expect(computeFullHeaderRows(false, false)).toBe(5);
    expect(computeFullHeaderRows(false, true)).toBe(6);

    const session = createSessionState("s1", "/home/joao/Projects/Anti-friction");
    session.title = "Refactor header";
    session.modelId = "gemini-4-neon";
    session.availableModels = [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }];

    const { lastFrame } = render(
      <ThemeProvider modelId="gemini-4-neon">
        <Header session={session} />
      </ThemeProvider>,
    );
    const frame = lastFrame() ?? "";
    const plain = frame.replace(/\x1b\[[0-9;]*m/g, "");
    const lines = plain.split("\n");
    expect(lines).toHaveLength(5);
    expect(plain).toContain("10");
    expect(plain).toContain("Ne");
    expect(plain).toContain("Neon");
    expect(plain).toContain("Supergravity");
    expect(plain).toContain("Refactor header");
    expect(plain).toContain("Gemini 4 Neon");
    expect(plain).toContain("Anti-friction");
    expect(plain).not.toContain("/home/");
    expect(plain).not.toContain("Mode:");
    expect(plain).not.toContain("Thinking:");
    expect(plain).not.toContain("/permissions-mode");
    expect(plain).not.toContain("Esc Cancel");
    const firstContentLine = lines[1] ?? "";
    expect(firstContentLine.indexOf("10")).toBeGreaterThanOrEqual(0);
    expect(firstContentLine.indexOf("10")).toBeLessThan(
      firstContentLine.indexOf("Refactor header"),
    );
  });

  it("Header shows the effort next to the model, full and compact", () => {
    const session = createSessionState("s1", "/home/joao/Projects/Anti-friction");
    session.modelId = "gemini-4-neon";
    session.availableModels = [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }];
    session.thoughtLevel = "high";
    for (const compact of [false, true]) {
      const { lastFrame } = render(
        <ThemeProvider modelId="gemini-4-neon">
          <Header session={session} mode={compact ? "compact" : "full"} />
        </ThemeProvider>,
      );
      const plain = (lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
      expect(plain).toContain("Gemini 4 Neon · high");
    }
  });

  it("compact Header renders the Small 4x2 tile (10 / Ne), Model and basename, and omits Mode/Thinking within HEADER_COMPACT_ROWS", () => {
    const session = createSessionState("s1", "/home/joao/Projects/Anti-friction");
    session.title = "Refactor header";
    session.modelId = "gemini-4-neon";
    session.availableModels = [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }];

    const { lastFrame } = render(
      <ThemeProvider modelId="gemini-4-neon">
        <Header session={session} mode="compact" />
      </ThemeProvider>,
    );
    const frame = lastFrame() ?? "";
    const plain = frame.replace(/\x1b\[[0-9;]*m/g, "");
    const lines = plain.split("\n");
    expect(lines).toHaveLength(HEADER_COMPACT_ROWS);
    expect(plain).toContain("10");
    expect(plain).toContain("Ne");
    expect(plain).not.toContain("Supergravity");
    expect(plain).toContain("Refactor header");
    expect(plain).toContain("Gemini 4 Neon");
    expect(plain).toContain("Anti-friction");
    expect(plain).not.toContain("/home/");
    expect(plain).not.toContain("Mode:");
    expect(plain).not.toContain("Thinking:");
    const firstContentLine = lines[1] ?? "";
    expect(firstContentLine.indexOf("10")).toBeGreaterThanOrEqual(0);
    expect(firstContentLine.indexOf("10")).toBeLessThan(
      firstContentLine.indexOf("Refactor header"),
    );
  });

  it("updates the rendered tile immediately when session.modelId switches from gemini-4-neon to gemini-4-carbon", () => {
    const neonSession = createSessionState("s1", "/workspace/app");
    neonSession.modelId = "gemini-4-neon";
    neonSession.availableModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ];

    const { lastFrame, rerender } = render(
      <ThemeProvider modelId="gemini-4-neon">
        <Header session={neonSession} />
      </ThemeProvider>,
    );
    expect(lastFrame() ?? "").toContain("Neon");
    expect(lastFrame() ?? "").toContain("Ne");

    const carbonSession: SessionState = {
      ...neonSession,
      modelId: "gemini-4-carbon",
    };
    rerender(
      <ThemeProvider modelId="gemini-4-carbon">
        <Header session={carbonSession} />
      </ThemeProvider>,
    );
    const updated = lastFrame() ?? "";
    expect(updated).toContain("Carbon");
    expect(updated).toContain("C");
    expect(updated).toContain("6");
    expect(updated).not.toContain("Neon");
  });

  it('renders "Current chat" placeholder title when the session is unnamed', () => {
    const session = createSessionState("s1", "/home/joao/Projects/Anti-friction");
    session.modelId = "gemini-4-neon";
    session.availableModels = [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }];

    const { lastFrame } = render(
      <ThemeProvider modelId="gemini-4-neon">
        <Header session={session} />
      </ThemeProvider>,
    );
    const plain = (lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(plain).toContain("Current chat");
  });

  it("keeps Supergravity title consistent across models while applying model accent to Model and Effort", () => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
    const extractPrefix = (frame: string, label: string): string => {
      const idx = frame.indexOf(label);
      expect(idx).toBeGreaterThan(-1);
      const before = frame.slice(Math.max(0, idx - 32), idx);
      const matches = [...before.matchAll(/\x1b\[[0-9;]*m/g)];
      return matches.length > 0 ? matches[matches.length - 1]![0] : "";
    };

    const neonSession = {
      ...createSessionState("s-neon", "/workspace/app"),
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
      availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
    };
    const argonSession = {
      ...createSessionState("s-argon", "/workspace/app"),
      modelId: "gemini-4-argon",
      thoughtLevel: "high",
      availableModels: [{ modelId: "gemini-4-argon", name: "Gemini 4 Argon" }],
    };

    for (const compact of [false, true]) {
      const neonFrame =
        render(
          <ThemeProvider modelId="gemini-4-neon" effort="high" colorMode="truecolor">
            <Header session={neonSession} mode={compact ? "compact" : "full"} columns={100} />
          </ThemeProvider>,
        ).lastFrame() ?? "";
      const argonFrame =
        render(
          <ThemeProvider modelId="gemini-4-argon" effort="high" colorMode="truecolor">
            <Header session={argonSession} mode={compact ? "compact" : "full"} columns={100} />
          </ThemeProvider>,
        ).lastFrame() ?? "";

      if (!compact) {
        const neonTitlePrefix = extractPrefix(neonFrame, "Supergravity");
        const argonTitlePrefix = extractPrefix(argonFrame, "Supergravity");
        expect(neonTitlePrefix).toBe(argonTitlePrefix);
        expect(neonTitlePrefix).not.toContain("38;2;");
      }

      const neonModelPrefix = extractPrefix(neonFrame, "Gemini 4 Neon");
      const neonEffortPrefix = extractPrefix(neonFrame, "high");
      const argonModelPrefix = extractPrefix(argonFrame, "Gemini 4 Argon");
      const argonEffortPrefix = extractPrefix(argonFrame, "high");
      expect(neonModelPrefix).toContain("38;2;");
      expect(neonEffortPrefix).toContain("38;2;");
      expect(argonModelPrefix).toContain("38;2;");
      expect(argonEffortPrefix).toContain("38;2;");
      expect(neonModelPrefix).not.toBe(argonModelPrefix);
      expect(neonEffortPrefix).not.toBe(argonEffortPrefix);
    }

    const orchSession = {
      ...createSessionState("s-orch", "/workspace/app"),
      modelId: "gemini-pro-orchestrator",
      thoughtLevel: "",
      availableModels: [{ modelId: "gemini-pro-orchestrator", name: "Orchestrator" }],
    };
    const orchFrame =
      render(
        <ThemeProvider modelId="gemini-pro-orchestrator" colorMode="truecolor">
          <Header session={orchSession} columns={100} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(extractPrefix(orchFrame, "Orchestrator")).toContain("38;2;");
    expect(orchFrame.replace(/\x1b\[[0-9;]*m/g, "")).not.toContain("Effort:");

    const noneFrame =
      render(
        <ThemeProvider modelId="gemini-4-neon" effort="high" colorMode="none">
          <Header session={neonSession} columns={100} />
        </ThemeProvider>,
      ).lastFrame() ?? "";
    expect(noneFrame).not.toContain("38;2;");
    expect(noneFrame.replace(/\x1b\[[0-9;]*m/g, "")).toContain("Supergravity");
    expect(noneFrame.replace(/\x1b\[[0-9;]*m/g, "")).toContain(
      "Gemini 4 Neon · high",
    );
    } finally {
      chalk.level = prevLevel;
    }
  });
});

describe("<Welcome /> ModelArt width fallbacks", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders Big art from 70 cols and only the text wordmark at 50 cols", async () => {
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const artMode =
      resolveColorMode() === "none"
        ? "none"
        : supportsTruecolor()
          ? "truecolor"
          : "ansi256";
    const neonBigLine = stripAnsi(getModelBigArtLines("neon", artMode, 0)[1]!).trim();

    let big!: ReturnType<typeof render>;
    await act(async () => {
      big = render(
        <ThemeProvider modelId="gemini-4-neon">
          <Box width={70} height={24}>
            <Welcome
              modelId="gemini-4-neon"
              columns={70}
              mascotState="idle"
              showMascot={true}
            />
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
        <ThemeProvider modelId="gemini-4-neon">
          <Box width={50} height={8}>
            <Welcome
              modelId="gemini-4-neon"
              columns={50}
              mascotState="idle"
              showMascot={true}
            />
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

describe("formatModeDisplay and <Footer />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("returns agy-aligned labels, prefixes, and colorMode-aware colors for built-in and custom modes", () => {
    for (const colorMode of ["truecolor", "ansi16"] as const) {
      const builtins = (["accept-edits", "auto", "plan"] as const).map((mode) => {
        const display = formatModeDisplay(mode, [], { colorMode });
        expect(display).toMatchObject({ prefix: "▸▸", label: mode });
        expect(display.color).toBeDefined();
        return display.color;
      });
      expect(new Set(builtins).size).toBe(3);
    }
    for (const mode of ["accept-edits", "auto", "plan"]) {
      expect(formatModeDisplay(mode, [], { colorMode: "none" }).color).toBeUndefined();
    }

    expect(formatModeDisplay("default", [])).toEqual({
      prefix: "▸",
      label: "default",
      dim: true,
    });

    expect(
      formatModeDisplay(
        "custom-mode",
        [{ id: "custom-mode", name: "Custom Mode" }],
        { customColor: "#ff00ff" },
      ),
    ).toEqual({
      prefix: "▸▸",
      label: "Custom Mode",
      color: "#ff00ff",
    });
    expect(
      formatModeDisplay("custom-mode", [], { customColor: "#ff00ff" }),
    ).toEqual({
      prefix: "▸▸",
      label: "custom-mode",
      color: "#ff00ff",
    });
    expect(
      formatModeDisplay("custom-mode", [], { customColor: "#ff00ff", colorMode: "none" }),
    ).toEqual({
      prefix: "▸▸",
      label: "custom-mode",
      color: undefined,
    });
  });

  it("renders agy-aligned labels for default, accept-edits, auto, and plan in <Footer />", async () => {
    const modes = [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ];
    for (const [modeId, expectedText, oldText] of [
      ["default", "▸ default", "default permissions"],
      ["accept-edits", "▸▸ accept-edits", "accept edits on"],
      ["auto", "▸▸ auto", "bypass permissions on"],
      ["plan", "▸▸ plan", "plan mode on"],
    ] as const) {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          <ThemeProvider modelId="gemini-4-neon">
            <Footer modeId={modeId} availableModes={modes} contextUsage={null} launchAutoCompact={null} />
          </ThemeProvider>,
        );
      });
      const frame = inst.lastFrame() ?? "";
      expect(frame).toContain(expectedText);
      expect(frame).not.toContain(oldText);
    }
  });
});

test("resolveModelSpec resolves fable, haiku, and gemini-4-argon consistently with zero catalog drift", () => {
  for (const id of ["claude-fable", "claude-haiku-4-5", "gemini-4-argon-high"]) {
    const spec = resolveModelSpec(id);
    expect(spec.family).not.toBe("unknown");
    expect(spec.accentHex).toMatch(/^#/);
    expect(spec.tileSymbol.length).toBeGreaterThan(0);
  }
});

test("model-art.generated.ts stays compact (<30 KB), sprites.generated.ts is deleted, and big art lines are memoized", () => {
  expect(fs.statSync(path.resolve("src/mascot/model-art.generated.ts")).size).toBeLessThan(30_000);
  expect(fs.existsSync(path.resolve("src/mascot/sprites.generated.ts"))).toBe(false);
  const linesA = getModelBigArtLines("neon", "truecolor", 0);
  const linesB = getModelBigArtLines("neon", "truecolor", 0);
  expect(linesA).toBe(linesB);
  expect(linesA.length).toBe(MODEL_BIG_ROWS);
});

test("truncateCells truncates long strings in linear time with exact cell width", () => {
  const start = performance.now();
  const out = truncateCells("word ".repeat(2_000), 40);
  expect(performance.now() - start).toBeLessThan(15);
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
  expect(onConsumed).toHaveBeenCalledWith(2);

  await act(async () => {
    inst.unmount();
  });
});

test("streaming chunks do not re-render memoized PromptInput when active chrome props stay unchanged", async () => {
  const { server, store, client } = createConnectedClient();
  await client.start();
  const sessionId = await client.createSession("/workspace/app");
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
    const subscribeActive = React.useCallback(
      (listener: () => void) => store.subscribeActive(listener),
      [],
    );
    const getSnapshot = React.useCallback(() => store.getActiveSession(), []);
    const activeSession = React.useSyncExternalStore(
      subscribeActive,
      getSnapshot,
      getSnapshot,
    );
    const config = useLocalConfig({
      localConfigStore: undefined,
      quotaManager: undefined,
      setBannerError: noop,
    });
    const actions = useSessionActions({
      client,
      store,
      activeSession,
      setBannerError: noop,
      closeOverlay: noop,
      updateConfig: config.updateConfig,
    });
    const isTurnRunning =
      activeSession !== null &&
      (activeSession.status === "thinking" || activeSession.status === "working");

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

    // PromptInput is React.memo and all chrome props stay referentially stable across chunks.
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

describe("Orchestrator Footer status & SubagentStrip live builders", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders Orch: summary in Footer when orchestratorStatus is provided, omits when undefined, and stays single-line on narrow terminals", async () => {
    const modes = [{ id: "auto", name: "Auto" }];
    const orchStatus = {
      plannerLabel: "Neon(high)",
      builderLabel: "Hydrogen(med)",
      activeBuilders: 1,
      maxParallel: 3,
      cacheStatus: "warm" as const,
    };

    let wide!: ReturnType<typeof render>;
    await act(async () => {
      wide = render(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <Footer
            modeId="auto"
            availableModes={modes}
            contextUsage={{ used: 42_000, size: 1_000_000 }}
            launchAutoCompact={null}
            orchestratorStatus={orchStatus}
            columns={140}
          />
        </ThemeProvider>,
      );
    });
    const wideFrame = wide.lastFrame() ?? "";
    expect(wideFrame).toContain(
      "Orch: Neon(high) → Hydrogen(med) · 1/3 builders · cache: warm",
    );
    expect(wideFrame.trimEnd().split("\n")).toHaveLength(1);
    await act(async () => {
      wide.unmount();
    });

    let withoutOrch!: ReturnType<typeof render>;
    await act(async () => {
      withoutOrch = render(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <Footer
            modeId="auto"
            availableModes={modes}
            contextUsage={{ used: 42_000, size: 1_000_000 }}
            launchAutoCompact={null}
            columns={140}
          />
        </ThemeProvider>,
      );
    });
    expect(withoutOrch.lastFrame() ?? "").not.toContain("Orch:");
    await act(async () => {
      withoutOrch.unmount();
    });

    let narrow!: ReturnType<typeof render>;
    await act(async () => {
      narrow = render(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <Footer
            modeId="auto"
            availableModes={modes}
            contextUsage={{ used: 42_000, size: 1_000_000 }}
            launchAutoCompact={null}
            orchestratorStatus={orchStatus}
            columns={45}
          />
        </ThemeProvider>,
      );
    });
    const narrowFrame = narrow.lastFrame() ?? "";
    expect(narrowFrame.trimEnd().split("\n")).toHaveLength(1);
    expect(narrowFrame).toContain("Ctx:");
    await act(async () => {
      narrow.unmount();
    });
  });

  it("renders live child Builders in SubagentStrip for working, waiting approval, warm idle, and cold states and respects maxRows", async () => {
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

    let full!: ReturnType<typeof render>;
    await act(async () => {
      full = render(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <SubagentStrip liveBuilders={liveBuilders} maxRows={6} />
        </ThemeProvider>,
      );
    });
    const fullFrame = full.lastFrame() ?? "";
    expect(fullFrame).toContain("◇ Builder · Hydrogen(med) · working");
    expect(fullFrame).toContain("▲ Builder · Hydrogen(low) · waiting approval");
    expect(fullFrame).toContain("● Builder · Neon(high) · 3m left");
    expect(fullFrame).toContain("● Builder · Hydrogen · cold");
    await act(async () => {
      full.unmount();
    });

    let capped!: ReturnType<typeof render>;
    await act(async () => {
      capped = render(
        <ThemeProvider modelId="gemini-4-neon" effort="high">
          <SubagentStrip liveBuilders={liveBuilders} maxRows={2} />
        </ThemeProvider>,
      );
    });
    const cappedLines = (capped.lastFrame() ?? "").trimEnd().split("\n");
    expect(cappedLines).toHaveLength(2);
    expect(cappedLines[1]).toContain("+3 more builders");
    await act(async () => {
      capped.unmount();
    });
  });

  it("falls back to orchestrator planner model and effort in newSessionDefaultsFromConfig when orchestrator is enabled", () => {
    expect(
      newSessionDefaultsFromConfig({
        defaultMode: "auto",
        orchestrator: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          planner: { model: "gemini-4-carbon", effort: "high" },
          builder: { model: "gemini-4-hydrogen", effort: "low" },
        },
      }),
    ).toEqual({
      modelId: "gemini-4-carbon",
      effort: "high",
      modeId: "auto",
    });

    // Explicit defaultModel / defaultEffort still win over planner fallback.
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultEffort: "medium",
        defaultMode: "auto",
        orchestrator: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
          planner: { model: "gemini-4-carbon", effort: "high" },
        },
      }),
    ).toEqual({
      modelId: "gemini-4-neon",
      effort: "medium",
      modeId: "auto",
    });

    // Disabled orchestrator does not affect newSessionDefaults.
    expect(
      newSessionDefaultsFromConfig({
        defaultMode: "auto",
        orchestrator: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: false,
          planner: { model: "gemini-4-carbon", effort: "high" },
        },
      }),
    ).toEqual({
      modeId: "auto",
    });

    // defaultRole: "planner" is forwarded only when orchestrator is enabled.
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultEffort: "medium",
        defaultRole: "planner",
        defaultMode: "auto",
        orchestrator: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      }),
    ).toEqual({
      modelId: "gemini-4-neon",
      effort: "medium",
      role: "planner",
      modeId: "auto",
    });
    expect(
      newSessionDefaultsFromConfig({
        defaultModel: "gemini-4-neon",
        defaultRole: "planner",
        defaultMode: "auto",
        orchestrator: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: false,
        },
      }),
    ).toEqual({
      modelId: "gemini-4-neon",
      modeId: "auto",
    });
  });

  it("only builds OrchestratorFooterStatus for role === 'planner' sessions", () => {
    const store = new SessionStore();
    const config = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "high" as const },
      builder: { model: "gemini-4-hydrogen", effort: "medium" as const },
      maxParallel: 3,
    };

    const plainSession = createSessionState("s-plain", "/repo", {
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    });
    store.upsertSession(plainSession);

    expect(
      buildOrchestratorFooterStatus({
        config,
        activeSession: plainSession,
        orchestrator: undefined,
      }),
    ).toBeUndefined();

    store.setSessionRole("s-plain", "planner");
    const plannerSession = store.getSession("s-plain")!;
    expect(
      buildOrchestratorFooterStatus({
        config,
        activeSession: plannerSession,
        orchestrator: undefined,
      }),
    ).toEqual({
      plannerLabel: "Neon(med)",
      builderLabel: "Hydrogen(med)",
      activeBuilders: 0,
      maxParallel: 3,
      cacheStatus: "cold",
    });
  });

  it("resolves gold theme and periodic tile metadata for orchestrator", () => {
    const ansiTheme = resolveModelTheme("orchestrator", undefined, { colorMode: "ansi16" });
    expect(ansiTheme.accent).toBe("yellow");

    const truecolorTheme = resolveModelTheme("orchestrator", undefined, { colorMode: "truecolor" });
    expect(truecolorTheme.accent).toBe("#F5B82E");
    expect(truecolorTheme.dimAccent).toMatch(/^#[0-9A-F]{6}$/);
    expect(truecolorTheme.dimAccent).not.toBe(truecolorTheme.accent);

    const tile = resolveModelTileSpec("orchestrator");
    expect(tile.accentHex).toBe("#F5B82E");
    expect(tile.symbolHex).toBe("#FDE68A");
    expect(tile.normal.top).toBe("OR");
    expect(tile.normal.symbol).toBe("Or");
    expect(tile.normal.name).toBe("Orch");
  });

  it("<Header /> with orchestratorPair shows Orchestrator branding, pair label, and gold Orchestrator tile", async () => {
    const session = createSessionState("s-orch", "/home/joao/Projects/supergravity-cli");
    session.modelId = "gemini-4-neon";
    session.thoughtLevel = "medium";
    session.role = "planner";
    session.availableModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ];
    const orchestratorPair = {
      plannerModelId: "gemini-4-neon",
      plannerEffort: "medium",
      builderModelId: "gemini-4-hydrogen",
      builderEffort: "medium",
    };

    let full!: ReturnType<typeof render>;
    await act(async () => {
      full = render(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <Header session={session} orchestratorPair={orchestratorPair} />
        </ThemeProvider>,
      );
    });
    const fullPlain = (full.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(fullPlain).toContain("Orchestrator · Neon(med) → Hydrogen(med)");
    expect(fullPlain).not.toContain("Gemini 4 Neon");
    expect(fullPlain).toContain("OR");
    expect(fullPlain).toContain("Or");
    expect(fullPlain).toContain("Orch");

    let compact!: ReturnType<typeof render>;
    await act(async () => {
      compact = render(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <Header session={session} orchestratorPair={orchestratorPair} mode="compact" />
        </ThemeProvider>,
      );
    });
    const compactPlain = (compact.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(compactPlain).toContain("Orchestrator · Neon(med) → Hydrogen(med)");
    expect(compactPlain).toContain("OR");
    expect(compactPlain).toContain("Or");
  });

  it("<Welcome /> with orchestratorPair renders Planner -> Executor tiles, gold arrow, and Orchestrator subtitle", async () => {
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const orchestratorPair = {
      plannerModelId: "gemini-4-neon",
      plannerEffort: "medium",
      builderModelId: "gemini-4-hydrogen",
      builderEffort: "medium",
    };

    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <Box width={80} height={18}>
            <Welcome
              modelId="gemini-4-neon"
              effort="medium"
              workspaceName="supergravity-cli"
              columns={80}
              mascotState="idle"
              showMascot={true}
              orchestratorPair={orchestratorPair}
            />
          </Box>
        </ThemeProvider>,
      );
    });

    await vi.waitFor(() => {
      const plain = stripAnsi(inst.lastFrame() ?? "");
      expect(plain).toContain("Ne");
      expect(plain).toContain("Neon");
      expect(plain).toContain("━━▶");
      expect(plain).toContain("H");
      expect(plain).toContain("Hydrogen");
      expect(plain).toContain("Orchestrator · Neon(med) → Hydrogen(med) · supergravity-cli");
    });
  });

  it("buildOrchestratorFooterStatus prefers live session model/effort over static config after /effort", () => {
    const plannerSession = createSessionState("s-live-effort", "/repo");
    plannerSession.modelId = "gemini-4-carbon";
    plannerSession.thoughtLevel = "low";
    plannerSession.role = "planner";
    plannerSession.availableModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ];
    const config = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "high" as const },
      builder: { model: "gemini-4-hydrogen", effort: "medium" as const },
    };

    expect(
      buildOrchestratorFooterStatus({
        config,
        activeSession: plannerSession,
        orchestrator: undefined,
      }),
    ).toEqual({
      plannerLabel: "Carbon(low)",
      builderLabel: "Hydrogen(med)",
      activeBuilders: 0,
      maxParallel: 3,
      cacheStatus: "cold",
    });
  });

  it("CustomOrchestratorBigArt falls back to compact small tiles under 29 cols and OR under 13 cols", async () => {
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    const orchestratorPair = {
      plannerModelId: "gemini-4-neon",
      plannerEffort: "medium",
      builderModelId: "gemini-4-hydrogen",
      builderEffort: "medium",
    };

    let narrowInst!: ReturnType<typeof render>;
    await act(async () => {
      narrowInst = render(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <ModelArt
            modelId="gemini-4-neon"
            orchestratorPair={orchestratorPair}
            state="idle"
            size="big"
            columns={24}
          />
        </ThemeProvider>,
      );
    });
    const narrowPlain = stripAnsi(narrowInst.lastFrame() ?? "");
    expect(narrowPlain).toContain("Ne");
    expect(narrowPlain).toContain("→");
    expect(narrowPlain).toContain("H");
    expect(narrowPlain).not.toContain("━━▶");
    expect(narrowPlain.split("\n").length).toBeLessThanOrEqual(2);

    let ultraNarrowInst!: ReturnType<typeof render>;
    await act(async () => {
      ultraNarrowInst = render(
        <ThemeProvider modelId="orchestrator" colorMode="truecolor">
          <ModelArt
            modelId="gemini-4-neon"
            orchestratorPair={orchestratorPair}
            state="idle"
            size="big"
            columns={10}
          />
        </ThemeProvider>,
      );
    });
    const ultraPlain = stripAnsi(ultraNarrowInst.lastFrame() ?? "").trim();
    expect(ultraPlain).toBe("OR");
  });
});

const mountedApps: RenderedTty[] = [];
afterEach(async () => {
  while (mountedApps.length > 0) await mountedApps.pop()!.unmount();
});

async function mountLayoutApp(
  columns: number,
  rows: number,
  session: Partial<SessionState> = {},
  props: Partial<AppProps> = {},
): Promise<RenderedTty> {
  const store = new SessionStore({ badgeThrottleMs: 0 });
  store.upsertSession(layoutSession(session));
  store.setActiveSession("s-1");
  const tty = await renderTty(
    React.createElement(App, {
      store,
      client: layoutClient(),
      workspaceRoot: "/workspace/app",
      ...props,
    }),
    { columns, rows },
  );
  mountedApps.push(tty);
  await waitForFrame(tty.getLastFrame, (frame) => frame.includes("Ctx"));
  return tty;
}

async function typeUntil(
  tty: RenderedTty,
  keys: string,
  done: (frame: string) => boolean,
): Promise<string> {
  await act(async () => {
    tty.stdin.write(keys);
  });
  return waitForFrame(tty.getLastFrame, done);
}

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
        const frame = await typeUntil(
          tty,
          "\u001b[200~one\ntwo\nthree\nfour\nfive\nsix\u001b[201~",
          (f) => f.includes("six"),
        );
        const lines = frame.replace(/\n$/, "").split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows);
        expect(lines.at(-1)).toContain("Ctx");
      });
});

describe("banner height", () => {
  it("clamps a long startup warning to three lines and labels it a warning", async () => {
    const warning = Array.from({ length: 40 }, (_, i) => `warning-word-${i}`).join(" ");
    const tty = await mountLayoutApp(
      60,
      16,
      { entries: makeLongEntries(6) },
      { startupWarning: warning },
    );
    const lines = tty.getLastFrame().replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(16);
    expect(lines.at(-1)).toContain("Ctx");
    const bannerLines = lines.filter((line) => line.includes("warning-word"));
    expect(bannerLines).toHaveLength(3);
    expect(bannerLines.at(-1)).toContain("…");
    expect(lines.join("\n")).not.toContain("Error:");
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
    const line = formatAutoCompactLine(
      75,
      resolveAutoCompactWindow(1_048_576, null),
      1_048_576,
    );
    expect(line).toContain(`(${formatModelWindow(400_000)})`);
    expect(line).not.toMatch(/\dK/);
  });
});

describe("background attention bell", () => {
  it("never writes control characters from a session title to the terminal", async () => {
    const writes: string[] = [];
    const isTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const badge = (status: BadgeSummary["status"]): BadgeSummary => ({
      sessionId: "bg",
      title: "evil\x1b]0;pwned\x07\x1b[2Jtitle",
      cwd: "/workspace/app",
      status,
      badge: "Idle",
      isActive: false,
    });
    function Probe({ badges }: { badges: BadgeSummary[] }) {
      useAttention(badges, true, false);
      return null;
    }
    try {
      const inst = render(<Probe badges={[badge("working")]} />);
      inst.rerender(<Probe badges={[badge("waiting_approval")]} />);
      await flushMicrotasks();
      const alerts = writes.filter((w) => w.includes("]9;"));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("title");
      expect(alerts[0]).toMatch(/^\x07\x1b\]9;[^\x00-\x1f]*\x07$/);
    } finally {
      process.stdout.isTTY = isTTY;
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
    store.setActiveSession("s-1");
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
      React.createElement(App, { store, client: layoutClient(), workspaceRoot: "/workspace/app" }),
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
    const s = createSessionState("s1", "/workspace/app");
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
      await waitForFrame(() => inst.lastFrame() ?? "", (f) => f.includes("gemini-4-neon")),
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
        const frame = await typeUntil(tty, "/", (f) =>
          f.split("\n").some((line) => line.includes("> /")),
        );
        const lines = frame.replace(/\n$/, "").split("\n");
        expect(lines.length).toBeLessThanOrEqual(rows);
        expect(lines.at(-1)).toContain("Ctx");
        expect(lines.some((line) => line.includes("> /"))).toBe(true);
        // The header row and the banner row keep their place while the menu is open.
        expect(lines[0]).toBe(before[0]);
        const bannerAt = (frameLines: string[]) =>
          frameLines.findIndex((line) => line.includes("agy 0.1"));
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
      // Six detail rows: the relative diff header and at least five lines of the diff.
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
          entries: [
            ...makeLongEntries(2),
            assistantEntry({ id: "e-code", text: "Run this:\n```sh\nnpm test\n```" }),
          ],
        },
        { writeClipboardText },
      );
      await typeUntil(tty, "/copy", (f) => f.includes("> /copy"));
      await typeUntil(tty, "\r", (f) => f.includes("Last response"));
      await typeUntil(tty, "\r", () => writeClipboardText.mock.calls.length > 0);
      const settled = await waitForFrame(tty.getLastFrame, (f) =>
        osc52Only ? /OSC 52/.test(f) : /copied/i.test(f),
      );
      expect(/OSC 52/.test(settled)).toBe(osc52Only);
    });
  }
});

describe("the slash menu without a session", () => {
  for (const rows of [8, 10, 14]) {
    it(`keeps the prompt and the no-session notice inside 60x${rows} with / typed`, async () => {
      const store = new SessionStore({ badgeThrottleMs: 0 });
      const tty = await renderTty(
        React.createElement(App, { store, client: layoutClient(), workspaceRoot: "/workspace/app" }),
        { columns: 60, rows },
      );
      mountedApps.push(tty);
      await waitForFrame(tty.getLastFrame, (f) => f.includes("No active session"));
      const frame = await typeUntil(tty, "/", (f) =>
        f.split("\n").some((line) => line.includes("> /")),
      );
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
    const hostile = (t: string) =>
      `${t}\u001b]8;;http://e\u001b]52;c;cHduZWQ=\u0007X\u0007\u001b[8mHID\u001b[0m`;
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
    const sid = await client.createSession("/workspace/app");
    store.setActiveSession(sid);
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }));
    });
    await act(async () => inst.stdin.write("go"));
    await act(async () => inst.stdin.write("\r"));
    await flushMicrotasks();
    await new Promise((r) => setTimeout(r, 300));
    await act(async () => inst.stdin.write("/model"));
    await act(async () => inst.stdin.write("\r"));
    await new Promise((r) => setTimeout(r, 300));
    const frames = inst.frames.join("\n");
    expect(frames).toContain("errmsg");
    expect(frames).not.toMatch(/\u001b\]52|\u001b\]8;;http|\u001b\[8m/);
  });
});
