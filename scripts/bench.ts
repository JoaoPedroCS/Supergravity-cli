import "./prefer-production-react.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import React from "react";
import { Box, render as inkRender } from "ink";
import { requireSessionId, requireWorkspaceRoot, type SessionId } from "../src/domain/ids.js";
import { SessionStore } from "../src/store/session-store.js";
import {
  computeEffortMultiplier,
  createLocalStatsStore,
  summarizeStats,
  type TurnStatRecord,
} from "../src/store/local-stats.js";
import { createLocalHistoryStore, loadPromptHistory, type PromptHistoryEntry } from "../src/store/local-history.js";
import { filterWorkspaceEntries, type WorkspaceEntry } from "../src/input/workspace-files.js";
import { App, type AcpClientLike } from "../src/ui/App.js";
import { type RenderObserverTarget, setRenderObserver } from "../src/ui/app/render-observer.js";
import { createXtermTerminal } from "./lib/xterm-terminal.js";
import { SearchCache, findTranscriptMatches } from "../src/ui/transcript-search.js";
import { ChatStream } from "../src/ui/ChatStream.js";
import { buildPermissionDetailLines } from "../src/ui/permission-details.js";
import { computeDiffStats, diffLines } from "../src/util/diff.js";
import { ThemeProvider } from "../src/ui/theme.js";
import type { SessionState, TranscriptEntry } from "../src/types/acp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");
const DIST_DIR = path.join(ROOT_DIR, "dist");

const WARMUP_RUNS = 1;
const BENCH_RUNS = 5;

interface BenchStats {
  medianMs: number;
  minMs: number;
  maxMs: number;
  samplesMs: number[];
}

interface MachineInfo {
  cpuModel: string;
  cpuCount: number;
  totalMemBytes: number;
  platform: string;
  release: string;
  arch: string;
  nodeVersion: string;
  commit?: string;
}

interface HistoryRecordBreakdown {
  enqueueMs: BenchStats;
  durableMs: BenchStats;
}

interface BenchCliOptions {
  jsonOut?: string;
  summaryOut?: string;
}

interface ModuleImportBreakdown {
  cliJsMs: BenchStats;
  inkMs: BenchStats;
  acpSdkMs: BenchStats;
  appJsMs: BenchStats;
  modelArtMs: BenchStats;
}

interface FileLineCount {
  path: string;
  lines: number;
}

interface StreamRenderCounts {
  appRoot: number;
  header: number;
  footer: number;
  activityDock: number;
  overlay: number;
  chatStream: number;
}

interface StreamingRenderBenchmark {
  chunks: number;
  textOnlyStream: StreamRenderCounts;
  textOnlyWithHelpOverlay: StreamRenderCounts;
  planDockUpdate: StreamRenderCounts;
  usageUpdate: StreamRenderCounts;
  statusUpdate: StreamRenderCounts;
}

interface BenchmarkReport {
  machine: MachineInfo;
  warmupRuns: number;
  runs: number;
  cliVersionMs: BenchStats;
  moduleImportMs: ModuleImportBreakdown;
  streaming500ChunksMs: BenchStats;
  streamingStdoutBytes: {
    medianBytes: number;
    minBytes: number;
    maxBytes: number;
    samplesBytes: number[];
  };
  streamingMixedMarkdown300LinesMs: BenchStats;
  streamingMixedMarkdown300LinesStdoutBytes: {
    medianBytes: number;
    minBytes: number;
    maxBytes: number;
    samplesBytes: number[];
  };
  streamingRenderCounts: StreamingRenderBenchmark;
  longChatScrollAndDragMs: BenchStats;
  transcriptSearchMs: Record<string, BenchStats>;
  atMention10kMs: BenchStats;
  permissionDiffMs: BenchStats;
  scatteredDiffMs: BenchStats;
  stats10kMs: BenchStats;
  historyRecordMs: HistoryRecordBreakdown;
  srcLines: number;
  topSrcFiles: FileLineCount[];
  distBytes: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function computeMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function summarizeSamples(samples: readonly number[]): BenchStats {
  const rounded = samples.map(round2);
  return {
    medianMs: round2(computeMedian(samples)),
    minMs: round2(Math.min(...samples)),
    maxMs: round2(Math.max(...samples)),
    samplesMs: rounded,
  };
}

function measureSync(fn: () => void, warmup = WARMUP_RUNS, runs = BENCH_RUNS): BenchStats {
  for (let i = 0; i < warmup; i += 1) {
    fn();
  }
  const samples: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return summarizeSamples(samples);
}

async function measureAsync<T>(
  fn: () => Promise<T>,
  warmup = WARMUP_RUNS,
  runs = BENCH_RUNS,
): Promise<{ stats: BenchStats; results: T[] }> {
  for (let i = 0; i < warmup; i += 1) {
    await fn();
  }
  const samples: number[] = [];
  const results: T[] = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    const result = await fn();
    samples.push(performance.now() - start);
    results.push(result);
  }
  return { stats: summarizeSamples(samples), results };
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createInMemoryTty(columns: number, rows: number) {
  let bytesWritten = 0;
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
    rows,
  });
  stdout.on("data", (chunk: Buffer | string) => {
    bytesWritten += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
  });

  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as PassThrough & NodeJS.ReadStream;

  return {
    stdout: stdout as unknown as PassThrough & NodeJS.WriteStream,
    stdin,
    resetByteCount: () => {
      bytesWritten = 0;
    },
    getByteCount: () => bytesWritten,
    destroy: () => {
      stdout.destroy();
      stdin.destroy();
    },
  };
}

function createStubClient(): AcpClientLike {
  return {
    createSession: async () => requireSessionId("bench-s1"),
    listSessions: async () => [],
    loadSession: async () => {},
    reloadSession: async () => {},
    forkSession: async () => requireSessionId("bench-s2"),
    addDirectory: async () => {},
    sendPrompt: async () => {},
    cancelTurn: async () => {},
    closeSession: async () => {},
    setModel: async () => {},
    setConfigOption: async () => {},
    resolvePermission: () => {},
    supportsImagePrompts: () => false,
    isLoggedOut: () => false,
  };
}

function buildTurns(turnCount: number, linesPerAssistantTurn: number): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let seq = 1;
  for (let t = 0; t < turnCount; t += 1) {
    entries.push({
      id: `bench-u-${seq++}`,
      role: "user",
      text: `Prompt turn ${t + 1}: analyze module ${t % 10} and summarize findings.`,
      toolCalls: [],
      blocks: [],
    });

    const lines: string[] = [
      `## Turn ${t + 1} Analysis`,
      "",
      `Inspecting component \`src/ui/module-${t % 8}.ts\` for layout and rendering behavior.`,
    ];
    while (lines.length < linesPerAssistantTurn) {
      const lineIdx = lines.length;
      if (lineIdx % 12 === 4) {
        lines.push("```ts");
        lines.push(`export function step${t}_${lineIdx}(value: number): number {`);
        lines.push("  return value * 2 + 1;");
        lines.push("}");
        lines.push("```");
      } else {
        lines.push(`- Detail ${lineIdx}: verified state transitions, memoization boundaries, and output sizing.`);
      }
    }
    const text = lines.slice(0, linesPerAssistantTurn).join("\n");
    entries.push({
      id: `bench-a-${seq++}`,
      role: "assistant",
      text,
      toolCalls: [],
      blocks: [{ kind: "text", text }],
    });
  }
  return entries;
}

function createPrePopulatedSession(
  sessionId: SessionId,
  turnCount: number,
  linesPerAssistantTurn: number,
): SessionState {
  return {
    sessionId,
    cwd: requireWorkspaceRoot(ROOT_DIR),
    additionalDirectories: [],
    title: "Benchmark session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    availableCommands: [{ name: "compact", description: "Compact context" }],
    entries: buildTurns(turnCount, linesPerAssistantTurn),
    activeTurn: null,
    taskSteps: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: { used: 42_000, size: 1_048_576 },
  };
}

function measureSubprocessImport(specifier: string): BenchStats {
  const code = `const t0 = performance.now(); await import(${JSON.stringify(specifier)}); process.stdout.write(String(performance.now() - t0));`;
  const runOne = (): number => {
    const out = execFileSync("node", ["--input-type=module", "-e", code], {
      cwd: ROOT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = Number(out.trim());
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid import timing output for ${specifier}: ${out}`);
    }
    return parsed;
  };

  for (let i = 0; i < WARMUP_RUNS; i += 1) {
    runOne();
  }
  const samples: number[] = [];
  for (let i = 0; i < BENCH_RUNS; i += 1) {
    samples.push(runOne());
  }
  return summarizeSamples(samples);
}

function buildStreamingChunks(totalChunks: number): string[] {
  const fragments = [
    "Analyzing the ",
    "render pipeline ",
    "and store updates ",
    "across active ",
    "components.\n",
    "- Check `SessionStore` ",
    "subscriptions and ",
    "batching behavior.\n",
    "```ts\n",
    "const next = updateState(prev);\n```\n",
  ];
  const chunks: string[] = [];
  for (let i = 0; i < totalChunks; i += 1) {
    chunks.push(fragments[i % fragments.length]!);
  }
  return chunks;
}

function buildMixedMarkdown300Lines(): string {
  const lines: string[] = [];
  let section = 1;
  while (lines.length < 300) {
    lines.push(`## Section ${section}: Streaming Pipeline Diagnostics`);
    lines.push("");
    lines.push(
      `Inspecting section ${section} for incremental markdown parsing, **inline emphasis**, and \`SessionStore\` state transitions without redundant reparsing.`,
    );
    lines.push(
      `Each chunk updates only the active tail block while completed headings, fences, and tables keep stable identities across frames.`,
    );
    lines.push("");
    lines.push("```ts");
    lines.push(`export function processSection${section}(input: readonly string[]): number {`);
    lines.push(`  let total = ${section};`);
    lines.push("  for (const item of input) {");
    lines.push("    total += item.trim().length;");
    lines.push("  }");
    lines.push("  return total;");
    lines.push("}");
    lines.push("```");
    lines.push("");
    lines.push("| Stage | Metric | Status | Notes |");
    lines.push("| --- | ---: | --- | --- |");
    lines.push(`| parse-${section} | ${section * 12} ms | ok | Reuse completed prefix blocks |`);
    lines.push(`| wrap-${section} | ${section * 4} rows | ok | Cache wrapped block heights |`);
    lines.push(`| paint-${section} | ${section * 128} B | ok | Preserve stable row keys |`);
    lines.push("");
    section += 1;
  }
  return `${lines.slice(0, 300).join("\n")}\n`;
}

function splitIntoStreamChunks(text: string, chunkSize = 24): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

async function benchRenderedStreamingTurn(
  sessionIdName: string,
  chunks: readonly string[],
  options: {
    batchSize?: number;
    activeEmitIntervalMs?: number;
    flushEachBatch?: boolean;
  } = {},
): Promise<{
  stats: BenchStats;
  bytes: { medianBytes: number; minBytes: number; maxBytes: number; samplesBytes: number[] };
}> {
  const batchSize = options.batchSize ?? 10;
  const client = createStubClient();

  const { results } = await measureAsync(async () => {
    const benchSessionId = requireSessionId(sessionIdName);
    const benchRoot = requireWorkspaceRoot(ROOT_DIR);
    const store = new SessionStore({
      badgeThrottleMs: 100,
      ...(options.activeEmitIntervalMs !== undefined ? { activeEmitIntervalMs: options.activeEmitIntervalMs } : {}),
    });
    store.upsertSession(createPrePopulatedSession(benchSessionId, 40, 14));
    store.setActiveSession(benchSessionId);

    const tty = createInMemoryTty(120, 40);
    const instance = inkRender(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: benchRoot,
        mouseEnabled: false,
      }),
      {
        stdout: tty.stdout,
        stdin: tty.stdin,
        debug: false,
        interactive: true,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );

    try {
      await instance.waitUntilRenderFlush();
      tty.resetByteCount();

      const start = performance.now();
      store.beginTurn(benchSessionId, "Explain the render pipeline.");
      for (let i = 0; i < chunks.length; i += batchSize) {
        const end = Math.min(chunks.length, i + batchSize);
        for (let j = i; j < end; j += 1) {
          store.applySessionUpdate(benchSessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: chunks[j]! },
          });
        }
        if (options.flushEachBatch) {
          await instance.waitUntilRenderFlush();
        } else {
          await yieldImmediate();
        }
      }
      store.completeTurn(benchSessionId, "end_turn");
      await instance.waitUntilRenderFlush();
      const elapsed = performance.now() - start;
      const bytes = tty.getByteCount();
      return { elapsed, bytes };
    } finally {
      instance.unmount();
      await instance.waitUntilExit().catch(() => {});
      store.dispose();
      tty.destroy();
    }
  });

  const innerSamples = results.map((r) => r.elapsed);
  const byteSamples = results.map((r) => r.bytes);
  return {
    stats: summarizeSamples(innerSamples),
    bytes: {
      medianBytes: Math.round(computeMedian(byteSamples)),
      minBytes: Math.min(...byteSamples),
      maxBytes: Math.max(...byteSamples),
      samplesBytes: byteSamples,
    },
  };
}

async function benchStreaming500Chunks(): Promise<{
  stats: BenchStats;
  bytes: { medianBytes: number; minBytes: number; maxBytes: number; samplesBytes: number[] };
}> {
  return benchRenderedStreamingTurn("bench-stream", buildStreamingChunks(500));
}

async function benchStreamingMixedMarkdown300Lines(): Promise<{
  stats: BenchStats;
  bytes: { medianBytes: number; minBytes: number; maxBytes: number; samplesBytes: number[] };
}> {
  const chunks = splitIntoStreamChunks(buildMixedMarkdown300Lines(), 32);
  return benchRenderedStreamingTurn("bench-stream-mixed-300", chunks, {
    batchSize: 10,
    activeEmitIntervalMs: 0,
    flushEachBatch: true,
  });
}

async function benchStreamingRenderCounts(): Promise<StreamingRenderBenchmark> {
  const chunks = buildStreamingChunks(500);
  const benchSessionId = requireSessionId("bench-render-counts");
  const benchRoot = requireWorkspaceRoot(ROOT_DIR);
  const client = createStubClient();
  const store = new SessionStore({ badgeThrottleMs: 0, activeEmitIntervalMs: 0 });
  store.upsertSession(createPrePopulatedSession(benchSessionId, 40, 14));
  store.setActiveSession(benchSessionId);

  const counts: StreamRenderCounts = {
    appRoot: 0,
    header: 0,
    footer: 0,
    activityDock: 0,
    overlay: 0,
    chatStream: 0,
  };
  const resetCounts = () => {
    counts.appRoot = 0;
    counts.header = 0;
    counts.footer = 0;
    counts.activityDock = 0;
    counts.overlay = 0;
    counts.chatStream = 0;
  };
  const snapshotCounts = (): StreamRenderCounts => ({ ...counts });

  setRenderObserver((target: RenderObserverTarget) => {
    counts[target] += 1;
  });

  const tty = createInMemoryTty(120, 40);
  const xterm = createXtermTerminal({ cols: 120, rows: 40 });
  const pendingWrites: Promise<void>[] = [];
  tty.stdout.on("data", (chunk: Buffer | string) => {
    pendingWrites.push(xterm.write(chunk.toString().replace(/\r?\n/g, "\r\n")));
  });

  const readRenderedScreen = async (): Promise<string> => {
    await instance.waitUntilRenderFlush();
    if (pendingWrites.length > 0) {
      const batch = pendingWrites.splice(0, pendingWrites.length);
      await Promise.all(batch);
    }
    await xterm.drain();
    return xterm.snapshot().text;
  };

  const waitForScreen = async (predicate: (screen: string) => boolean, label: string, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    let lastScreen = "";
    while (Date.now() < deadline) {
      lastScreen = await readRenderedScreen();
      if (predicate(lastScreen)) {
        return;
      }
      await sleep(10);
    }
    throw new Error(`Timed out waiting for ${label}. Last screen:\n${lastScreen}`);
  };

  const isHelpVisible = (screen: string) =>
    screen.includes("Help") && screen.includes("clear/close") && screen.includes("Search:");

  const appElement = () =>
    React.createElement(App, {
      store,
      client,
      workspaceRoot: benchRoot,
      mouseEnabled: false,
    });

  const instance = inkRender(appElement(), {
    stdout: tty.stdout,
    stdin: tty.stdin,
    debug: false,
    interactive: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });

  const streamTextBatches = async () => {
    for (let i = 0; i < chunks.length; i += 10) {
      const end = Math.min(chunks.length, i + 10);
      for (let j = i; j < end; j += 1) {
        store.applySessionUpdate(benchSessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunks[j]! },
        });
      }
      await yieldImmediate();
    }
    await instance.waitUntilRenderFlush();
  };

  try {
    await instance.waitUntilRenderFlush();
    store.beginTurn(benchSessionId, "Explain the render pipeline.");
    await instance.waitUntilRenderFlush();
    resetCounts();

    await streamTextBatches();
    const textOnlyStream = snapshotCounts();

    tty.stdin.write("?");
    await waitForScreen((screen) => isHelpVisible(screen) && counts.overlay > 0, "/help overlay to open");
    resetCounts();

    await streamTextBatches();
    const textOnlyWithHelpOverlay = snapshotCounts();

    resetCounts();
    store.applySessionUpdate(benchSessionId, {
      sessionUpdate: "usage_update",
      used: 64_000,
      size: 1_000_000,
    });
    await yieldImmediate();
    await instance.waitUntilRenderFlush();
    const usageUpdate = snapshotCounts();

    tty.stdin.write("\u001b");
    await waitForScreen(
      (screen) => !screen.includes("clear/close") && !screen.includes("Search:"),
      "/help overlay to close",
    );
    resetCounts();

    store.applySessionUpdate(benchSessionId, {
      sessionUpdate: "plan",
      entries: [{ content: "Measure dock height", status: "in_progress", priority: "high" }],
    });
    await yieldImmediate();
    await instance.waitUntilRenderFlush();
    const planDockUpdate = snapshotCounts();

    resetCounts();
    store.completeTurn(benchSessionId, "end_turn");
    await yieldImmediate();
    await instance.waitUntilRenderFlush();
    const statusUpdate = snapshotCounts();

    return {
      chunks: chunks.length,
      textOnlyStream,
      textOnlyWithHelpOverlay,
      planDockUpdate,
      usageUpdate,
      statusUpdate,
    };
  } finally {
    setRenderObserver(null);
    instance.unmount();
    await instance.waitUntilExit().catch(() => {});
    store.dispose();
    xterm.dispose();
    tty.destroy();
  }
}

function benchTranscriptSearch(): Record<string, BenchStats> {
  const entries = buildTurns(60, 38);
  const live: TranscriptEntry = {
    id: "live",
    role: "assistant",
    text: "",
    blocks: [],
    toolCalls: [
      {
        toolCallId: "bench",
        name: "run_command",
        title: "Build",
        status: "in_progress",
        locations: [],
        rawOutput: { output: "x".repeat(100).concat("\n").repeat(10_000) + "needle" },
      },
    ],
  };
  const search = (cache: SearchCache, activeTurn: TranscriptEntry, query: string) => {
    if (findTranscriptMatches(entries, query, "text", { cache, activeTurn }).length !== 1) {
      throw new Error("Missing search hit in benchmark output");
    }
  };
  const cache = new SearchCache();
  search(cache, live, "need");
  return {
    cold: measureSync(() => search(new SearchCache(), live, "need")),
    edit: measureSync(() => search(cache, live, "needle")),
    stream: measureSync(() => search(cache, { ...live, blocks: [{ kind: "text", text: "update" }] }, "needle")),
  };
}

async function benchLongChatScrollAndDrag(): Promise<BenchStats> {
  const entries = buildTurns(60, 38);

  const { results } = await measureAsync(async () => {
    const tty = createInMemoryTty(100, 30);
    const element = React.createElement(ThemeProvider, {
      modelId: "gemini-4-neon",
      children: React.createElement(
        Box,
        { width: 100, height: 30, flexDirection: "column" },
        React.createElement(ChatStream, {
          entries,
          activeTurn: null,
          hideTrailingChoices: false,
          scrollKeysActive: true,
          mouseScrollActive: true,
          hyperlinksEnabled: false,
        }),
      ),
    });

    const instance = inkRender(element, {
      stdout: tty.stdout,
      stdin: tty.stdin,
      debug: false,
      interactive: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });

    try {
      await instance.waitUntilRenderFlush();
      await sleep(20);

      const start = performance.now();
      for (let i = 0; i < 20; i += 1) {
        const button = i < 15 ? 64 : 65;
        tty.stdin.write(`\u001b[<${button};10;10M`);
        await yieldImmediate();
      }

      tty.stdin.write("\u001b[<0;2;2M");
      await yieldImmediate();
      for (let i = 0; i < 30; i += 1) {
        const x = 2 + i;
        const y = 2 + Math.floor((i * 18) / 29);
        tty.stdin.write(`\u001b[<32;${x};${y}M`);
        await yieldImmediate();
      }
      tty.stdin.write("\u001b[<0;31;20m");
      await instance.waitUntilRenderFlush();

      return performance.now() - start;
    } finally {
      instance.unmount();
      await instance.waitUntilExit().catch(() => {});
      tty.destroy();
    }
  });

  return summarizeSamples(results);
}

function buildSyntheticWorkspaceEntries(total: number): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [
    { path: "src", isDir: true },
    { path: "src/ui", isDir: true },
    { path: "src/ui/app", isDir: true },
    { path: "src/ui/App.tsx", isDir: false },
    { path: "src/ui/app/overlay.ts", isDir: false },
    { path: "src/ui/app/slash-dispatch.ts", isDir: false },
    { path: "src/ui/app/use-layout-budget.ts", isDir: false },
  ];

  const roots = ["src", "tests", "packages", "docs", "scripts", "lib"];
  const areas = ["ui", "acp", "store", "input", "domain", "util", "core", "api"];
  let idx = 0;
  while (entries.length < total) {
    const root = roots[idx % roots.length]!;
    const area = areas[(idx >> 2) % areas.length]!;
    const sub = `mod-${idx % 40}`;
    if (idx % 10 === 0) {
      entries.push({ path: `${root}/${area}/${sub}`, isDir: true });
    } else {
      const ext = idx % 3 === 0 ? "tsx" : "ts";
      entries.push({ path: `${root}/${area}/${sub}/file-${idx}.${ext}`, isDir: false });
    }
    idx += 1;
  }
  return entries;
}

function benchAtMention10k(): BenchStats {
  const entries = buildSyntheticWorkspaceEntries(10_000);
  const queries = ["", "s", "sr", "src/ui/app"] as const;
  return measureSync(() => {
    let totalMatched = 0;
    for (const q of queries) {
      totalMatched += filterWorkspaceEntries(entries, q, 50).length;
    }
    if (totalMatched === 0) {
      throw new Error("Expected at-mention benchmark queries to match entries");
    }
  });
}

function benchPermissionDiff(): BenchStats {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const base = `export const line_${i} = computeValue(${i}, "baseline-payload");`;
    oldLines.push(base);
    if (i >= 24 && (i - 24) % 24 === 0 && i < 24 + 40 * 24) {
      newLines.push(`export const line_${i} = computeUpdatedValue(${i}, "modified-payload");`);
    } else {
      newLines.push(base);
    }
  }
  const oldText = oldLines.join("\n");
  const newText = newLines.join("\n");

  return measureSync(() => {
    const lines = buildPermissionDetailLines(
      {
        rawInput: { path: "src/ui/App.tsx" },
        content: [
          {
            kind: "diff",
            path: "src/ui/App.tsx",
            oldText,
            newText,
          },
        ],
      },
      80,
    );
    if (lines.length === 0) {
      throw new Error("Expected permission diff lines");
    }
  });
}

/** Every tenth of 30,000 unique lines changed: past Myers' edit cap, so the patience fallback runs. */
function benchScatteredDiff(): BenchStats {
  const oldLines = Array.from({ length: 30_000 }, (_, i) => `export const line_${i} = value(${i});`);
  const newLines = oldLines.map((line, i) => (i % 10 === 0 ? `${line} // changed` : line));
  const oldText = oldLines.join("\n");
  const newText = newLines.join("\n");
  return measureSync(() => {
    const stats = computeDiffStats(diffLines(oldText, newText));
    if (stats.added !== 3000 || stats.removed !== 3000) {
      throw new Error(`Expected 3000 changed lines each way, got ${JSON.stringify(stats)}`);
    }
  });
}

function benchStats10k(): BenchStats {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-bench-stats-"));
  const statsPath = path.join(tmpDir, "stats.jsonl");
  const baseTs = 1_760_000_000_000;
  const models = ["gemini-4-neon", "claude-opus-5-5", "gemini-pro-orchestrator-neon"] as const;
  const efforts = ["low", "medium", "high", "xhigh"] as const;
  const dayMs = 86_400_000;

  try {
    const lines: string[] = [];
    for (let i = 0; i < 10_000; i += 1) {
      const dayOffset = Math.floor((i * 120) / 10_000);
      const record: TurnStatRecord = {
        ts: baseTs + dayOffset * dayMs + (i % 100) * 1000,
        sessionId: requireSessionId(`s-${(i % 200) + 1}`),
        modelId: models[i % models.length]!,
        effort: efforts[i % efforts.length]!,
        inputTokens: 1200 + (i % 500),
        outputTokens: 450 + (i % 300),
        cachedReadTokens: 800 + (i % 200),
        cachedWriteTokens: 100,
        thoughtTokens: 300 + (i % 250),
        totalTokens: 2850 + (i % 1050),
      };
      lines.push(JSON.stringify(record));
    }
    fs.writeFileSync(statsPath, `${lines.join("\n")}\n`, "utf8");
    const now = baseTs + 120 * dayMs;

    return measureSync(() => {
      const store = createLocalStatsStore(statsPath);
      const turns = store.getTurns();
      const summary = summarizeStats(turns, "all", now);
      const mult = computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium");
      if (summary.turns !== 10_000 || mult === null) {
        throw new Error("Unexpected stats10k benchmark result");
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function benchHistoryRecord(): HistoryRecordBreakdown {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-bench-history-"));
  const historyPath = path.join(tmpDir, "history.json");
  const baseTs = 1_760_000_000_000;
  const payload = "x".repeat(980);

  try {
    const seed: PromptHistoryEntry[] = [];
    for (let i = 0; i < 2_000; i += 1) {
      seed.push({
        text: `Seed prompt ${i}: ${payload}`,
        ts: baseTs + i * 1000,
        cwd: `/bench/workspace-${i % 5}`,
      });
    }
    fs.writeFileSync(historyPath, JSON.stringify(seed), "utf8");

    const store = createLocalHistoryStore(historyPath);
    let seq = 0;
    const runOne = (): { enqueue: number; durable: number } => {
      const prompt = `Bench prompt ${seq++}: analyze module and summarize findings.`;
      const start = performance.now();
      store.record(prompt, "/bench/workspace-0");
      const enqueue = performance.now() - start;
      store.flushSync?.();
      const durable = performance.now() - start;
      const saved = loadPromptHistory(historyPath).at(-1);
      if (saved?.text !== prompt || saved.cwd !== "/bench/workspace-0") {
        throw new Error("historyRecordMs failed to persist the recorded prompt");
      }
      return { enqueue, durable };
    };

    for (let i = 0; i < WARMUP_RUNS; i += 1) {
      runOne();
    }
    const enqueueSamples: number[] = [];
    const durableSamples: number[] = [];
    for (let i = 0; i < BENCH_RUNS; i += 1) {
      const sample = runOne();
      enqueueSamples.push(sample.enqueue);
      durableSamples.push(sample.durable);
    }

    return {
      enqueueMs: summarizeSamples(enqueueSamples),
      durableMs: summarizeSamples(durableSamples),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function collectMachineInfo(): MachineInfo {
  const cpus = os.cpus();
  const commit = process.env.GITHUB_SHA || undefined;
  return {
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemBytes: os.totalmem(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    ...(commit ? { commit } : {}),
  };
}

function parseArgs(argv: readonly string[]): BenchCliOptions {
  const options: BenchCliOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json-out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --json-out");
      }
      options.jsonOut = value;
      i += 1;
    } else if (arg.startsWith("--json-out=")) {
      const value = arg.slice("--json-out=".length);
      if (!value) {
        throw new Error("Missing value for --json-out");
      }
      options.jsonOut = value;
    } else if (arg === "--summary-out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --summary-out");
      }
      options.summaryOut = value;
      i += 1;
    } else if (arg.startsWith("--summary-out=")) {
      const value = arg.slice("--summary-out=".length);
      if (!value) {
        throw new Error("Missing value for --summary-out");
      }
      options.summaryOut = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) {
    return out;
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function collectCodebaseMetrics(): {
  srcLines: number;
  topSrcFiles: FileLineCount[];
  distBytes: number;
} {
  const srcFiles = walkFiles(SRC_DIR).filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"));
  const fileCounts: FileLineCount[] = srcFiles.map((file) => {
    const text = fs.readFileSync(file, "utf8");
    const lines = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    return {
      path: path.relative(ROOT_DIR, file).replace(/\\/g, "/"),
      lines,
    };
  });
  fileCounts.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  const srcLines = fileCounts.reduce((sum, item) => sum + item.lines, 0);
  const topSrcFiles = fileCounts.slice(0, 10);

  const distFiles = walkFiles(DIST_DIR);
  const distBytes = distFiles.reduce((sum, file) => sum + fs.statSync(file).size, 0);

  return { srcLines, topSrcFiles, distBytes };
}

function formatMarkdownTable(report: BenchmarkReport): string {
  const rows: Array<[string, string, string]> = [
    [
      "cliVersionMs",
      `${report.cliVersionMs.medianMs} ms`,
      `${report.cliVersionMs.minMs}..${report.cliVersionMs.maxMs} ms`,
    ],
    [
      "moduleImport (dist/cli.js)",
      `${report.moduleImportMs.cliJsMs.medianMs} ms`,
      `${report.moduleImportMs.cliJsMs.minMs}..${report.moduleImportMs.cliJsMs.maxMs} ms`,
    ],
    [
      "moduleImport (ink)",
      `${report.moduleImportMs.inkMs.medianMs} ms`,
      `${report.moduleImportMs.inkMs.minMs}..${report.moduleImportMs.inkMs.maxMs} ms`,
    ],
    [
      "moduleImport (@agentclientprotocol/sdk)",
      `${report.moduleImportMs.acpSdkMs.medianMs} ms`,
      `${report.moduleImportMs.acpSdkMs.minMs}..${report.moduleImportMs.acpSdkMs.maxMs} ms`,
    ],
    [
      "moduleImport (dist/ui/App.js)",
      `${report.moduleImportMs.appJsMs.medianMs} ms`,
      `${report.moduleImportMs.appJsMs.minMs}..${report.moduleImportMs.appJsMs.maxMs} ms`,
    ],
    [
      "moduleImport (model-art.generated.js)",
      `${report.moduleImportMs.modelArtMs.medianMs} ms`,
      `${report.moduleImportMs.modelArtMs.minMs}..${report.moduleImportMs.modelArtMs.maxMs} ms`,
    ],
    [
      "streaming500ChunksMs",
      `${report.streaming500ChunksMs.medianMs} ms`,
      `${report.streaming500ChunksMs.minMs}..${report.streaming500ChunksMs.maxMs} ms`,
    ],
    [
      "streamingStdoutBytes",
      `${report.streamingStdoutBytes.medianBytes} B`,
      `${report.streamingStdoutBytes.minBytes}..${report.streamingStdoutBytes.maxBytes} B`,
    ],
    [
      "streamingMixedMarkdown300LinesMs",
      `${report.streamingMixedMarkdown300LinesMs.medianMs} ms`,
      `${report.streamingMixedMarkdown300LinesMs.minMs}..${report.streamingMixedMarkdown300LinesMs.maxMs} ms`,
    ],
    [
      "streamingMixedMarkdown300LinesStdoutBytes",
      `${report.streamingMixedMarkdown300LinesStdoutBytes.medianBytes} B`,
      `${report.streamingMixedMarkdown300LinesStdoutBytes.minBytes}..${report.streamingMixedMarkdown300LinesStdoutBytes.maxBytes} B`,
    ],
    [
      "streamingRenderCounts (text-only)",
      `chat=${report.streamingRenderCounts.textOnlyStream.chatStream}`,
      `appRoot=${report.streamingRenderCounts.textOnlyStream.appRoot}, header=${report.streamingRenderCounts.textOnlyStream.header}, footer=${report.streamingRenderCounts.textOnlyStream.footer}, dock=${report.streamingRenderCounts.textOnlyStream.activityDock}, overlay=${report.streamingRenderCounts.textOnlyStream.overlay}`,
    ],
    [
      "streamingRenderCounts (text-only + /help)",
      `chat=${report.streamingRenderCounts.textOnlyWithHelpOverlay.chatStream}`,
      `appRoot=${report.streamingRenderCounts.textOnlyWithHelpOverlay.appRoot}, header=${report.streamingRenderCounts.textOnlyWithHelpOverlay.header}, footer=${report.streamingRenderCounts.textOnlyWithHelpOverlay.footer}, dock=${report.streamingRenderCounts.textOnlyWithHelpOverlay.activityDock}, overlay=${report.streamingRenderCounts.textOnlyWithHelpOverlay.overlay}`,
    ],
    [
      "streamingRenderCounts (plan dock)",
      `dock=${report.streamingRenderCounts.planDockUpdate.activityDock}`,
      `appRoot=${report.streamingRenderCounts.planDockUpdate.appRoot}, header=${report.streamingRenderCounts.planDockUpdate.header}, footer=${report.streamingRenderCounts.planDockUpdate.footer}, overlay=${report.streamingRenderCounts.planDockUpdate.overlay}, chat=${report.streamingRenderCounts.planDockUpdate.chatStream}`,
    ],
    [
      "streamingRenderCounts (usage + /help)",
      `footer=${report.streamingRenderCounts.usageUpdate.footer}`,
      `appRoot=${report.streamingRenderCounts.usageUpdate.appRoot}, header=${report.streamingRenderCounts.usageUpdate.header}, dock=${report.streamingRenderCounts.usageUpdate.activityDock}, overlay=${report.streamingRenderCounts.usageUpdate.overlay}, chat=${report.streamingRenderCounts.usageUpdate.chatStream}`,
    ],
    [
      "streamingRenderCounts (status)",
      `appRoot=${report.streamingRenderCounts.statusUpdate.appRoot}`,
      `header=${report.streamingRenderCounts.statusUpdate.header}, footer=${report.streamingRenderCounts.statusUpdate.footer}, dock=${report.streamingRenderCounts.statusUpdate.activityDock}, overlay=${report.streamingRenderCounts.statusUpdate.overlay}, chat=${report.streamingRenderCounts.statusUpdate.chatStream}`,
    ],
    [
      "longChatScrollAndDragMs",
      `${report.longChatScrollAndDragMs.medianMs} ms`,
      `${report.longChatScrollAndDragMs.minMs}..${report.longChatScrollAndDragMs.maxMs} ms`,
    ],
    [
      "atMention10kMs",
      `${report.atMention10kMs.medianMs} ms`,
      `${report.atMention10kMs.minMs}..${report.atMention10kMs.maxMs} ms`,
    ],
    [
      "permissionDiffMs",
      `${report.permissionDiffMs.medianMs} ms`,
      `${report.permissionDiffMs.minMs}..${report.permissionDiffMs.maxMs} ms`,
    ],
    [
      "scatteredDiffMs",
      `${report.scatteredDiffMs.medianMs} ms`,
      `${report.scatteredDiffMs.minMs}..${report.scatteredDiffMs.maxMs} ms`,
    ],
    ["stats10kMs", `${report.stats10kMs.medianMs} ms`, `${report.stats10kMs.minMs}..${report.stats10kMs.maxMs} ms`],
    ...Object.entries(report.transcriptSearchMs).map<[string, string, string]>(([mode, stats]) => [
      `transcriptSearchMs (${mode})`,
      `${stats.medianMs} ms`,
      `${stats.minMs}..${stats.maxMs} ms`,
    ]),
    [
      "historyRecordMs (enqueue)",
      `${report.historyRecordMs.enqueueMs.medianMs} ms`,
      `${report.historyRecordMs.enqueueMs.minMs}..${report.historyRecordMs.enqueueMs.maxMs} ms`,
    ],
    [
      "historyRecordMs (durable)",
      `${report.historyRecordMs.durableMs.medianMs} ms`,
      `${report.historyRecordMs.durableMs.minMs}..${report.historyRecordMs.durableMs.maxMs} ms`,
    ],
    ["srcLines", `${report.srcLines}`, "src/**/*.{ts,tsx}"],
    ["distBytes", `${report.distBytes} B`, `${(report.distBytes / (1024 * 1024)).toFixed(2)} MiB`],
  ];

  const memGiB = (report.machine.totalMemBytes / (1024 * 1024 * 1024)).toFixed(1);
  const commitPart = report.machine.commit ? ` · **Commit:** \`${report.machine.commit.slice(0, 12)}\`` : "";
  const lines = [
    "### Benchmarks",
    "",
    `- **Machine:** \`${report.machine.cpuModel}\` (${report.machine.cpuCount} CPUs, ${memGiB} GiB RAM)`,
    `- **OS:** \`${report.machine.platform} ${report.machine.release} (${report.machine.arch})\` · **Node:** \`${report.machine.nodeVersion}\`${commitPart}`,
    `- **Runs:** ${report.runs} (warmup: ${report.warmupRuns})`,
    "",
    "| Metric | Median | Range / Notes |",
    "| --- | ---: | ---: |",
    ...rows.map(([metric, median, range]) => `| ${metric} | ${median} | ${range} |`),
    "",
    "| Top 10 Largest `src/` Files | Lines |",
    "| --- | ---: |",
    ...report.topSrcFiles.map((f) => `| ${f.path} | ${f.lines} |`),
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const cliDistPath = path.join(DIST_DIR, "cli.js");
  if (!fs.existsSync(cliDistPath)) {
    throw new Error("dist/cli.js not found. Run `npm run build` before `npm run bench`.");
  }

  const cliVersionMs = measureSync(() => {
    execFileSync("node", ["dist/cli.js", "--version"], {
      cwd: ROOT_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  const moduleImportMs: ModuleImportBreakdown = {
    cliJsMs: measureSubprocessImport("./dist/cli.js"),
    inkMs: measureSubprocessImport("ink"),
    acpSdkMs: measureSubprocessImport("@agentclientprotocol/sdk"),
    appJsMs: measureSubprocessImport("./dist/ui/App.js"),
    modelArtMs: measureSubprocessImport("./dist/mascot/model-art.generated.js"),
  };

  const streaming = await benchStreaming500Chunks();
  const streamingMixed300 = await benchStreamingMixedMarkdown300Lines();
  const streamingRenderCounts = await benchStreamingRenderCounts();
  const longChatScrollAndDragMs = await benchLongChatScrollAndDrag();
  const atMention10kMs = benchAtMention10k();
  const permissionDiffMs = benchPermissionDiff();
  const scatteredDiffMs = benchScatteredDiff();
  const stats10kMs = benchStats10k();
  const historyRecordMs = benchHistoryRecord();
  const codebase = collectCodebaseMetrics();

  const report: BenchmarkReport = {
    machine: collectMachineInfo(),
    warmupRuns: WARMUP_RUNS,
    runs: BENCH_RUNS,
    cliVersionMs,
    moduleImportMs,
    streaming500ChunksMs: streaming.stats,
    streamingStdoutBytes: streaming.bytes,
    streamingMixedMarkdown300LinesMs: streamingMixed300.stats,
    streamingMixedMarkdown300LinesStdoutBytes: streamingMixed300.bytes,
    streamingRenderCounts,
    longChatScrollAndDragMs,
    transcriptSearchMs: benchTranscriptSearch(),
    atMention10kMs,
    permissionDiffMs,
    scatteredDiffMs,
    stats10kMs,
    historyRecordMs,
    srcLines: codebase.srcLines,
    topSrcFiles: codebase.topSrcFiles,
    distBytes: codebase.distBytes,
  };

  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const summaryText = `${formatMarkdownTable(report)}\n`;

  if (options.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(options.jsonOut)), { recursive: true });
    fs.writeFileSync(options.jsonOut, jsonText, "utf8");
  }
  if (options.summaryOut) {
    fs.mkdirSync(path.dirname(path.resolve(options.summaryOut)), { recursive: true });
    fs.writeFileSync(options.summaryOut, summaryText, "utf8");
  }
  if (!options.jsonOut && !options.summaryOut) {
    process.stdout.write(`${jsonText}\n`);
    process.stdout.write(summaryText);
  }
}

await main();
