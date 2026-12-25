#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { errorMessage, isRecord } from "../src/util/guards.js";
import { stripTerminalControls } from "../src/util/terminal-text.js";
import { buildOrchestratorEvalReceipt, type OrchestratorEvalReport } from "./eval-orchestrator.js";
import { createAsyncLock, runDag, runWithConcurrency, type AsyncLock } from "./lib/async-pool.js";
import { runGuardrailsDiffCheck } from "./lib/guardrails-diff.js";
import type { WritableTextStream } from "./lib/headless-redaction.js";
import {
  createReceipt,
  sanitizeReceiptText,
  upsertReviewReceipts,
  type ReceiptContext,
  type ReceiptStatus,
  type ReceiptV1,
} from "./lib/receipts.js";
import {
  evaluateRouteSatisfaction,
  planVerificationRoutes,
  VERIFY_SCENARIOS,
  type RoutePlan,
  type VerifyScenarioId,
} from "./lib/verify-routes.js";
import { buildAgyProbeReceipt, type runAgyProbe } from "./probe-agy.js";

export interface CommandExecutionResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandRunnerOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly interactive?: boolean;
}

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options: CommandRunnerOptions,
) => CommandExecutionResult;

export type AsyncCommandRunner = (
  cmd: string,
  args: readonly string[],
  options: CommandRunnerOptions,
) => Promise<CommandExecutionResult>;

export interface VerifyLiveDeps {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly stdout?: WritableTextStream;
  readonly stderr?: WritableTextStream;
  readonly runCommand?: CommandRunner;
  readonly runCommandAsync?: AsyncCommandRunner;
}

interface ParsedVerifyLiveArgs {
  readonly all: boolean;
  readonly dryRun: boolean;
  readonly checkOnly: boolean;
  readonly base?: string;
  readonly milestone?: string;
  readonly help: boolean;
  readonly error?: string;
}

function parseVerifyLiveArgs(argv: readonly string[]): ParsedVerifyLiveArgs {
  let all = false;
  let dryRun = false;
  let checkOnly = false;
  let help = false;
  let base: string | undefined;
  let milestone: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--all" || arg === "--full") {
      all = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--check-only") {
      checkOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--base" || arg.startsWith("--base=")) {
      const val = arg === "--base" ? argv[++i] : arg.slice("--base=".length);
      if (!val) return { all, dryRun, checkOnly, help, error: "--base requires a Git ref" };
      base = val;
    } else if (arg === "--milestone" || arg.startsWith("--milestone=")) {
      const val = arg === "--milestone" ? argv[++i] : arg.slice("--milestone=".length);
      if (!val) return { all, dryRun, checkOnly, help, error: "--milestone requires a semver version" };
      milestone = val;
    } else {
      return { all, dryRun, checkOnly, help, error: `Unknown option: ${arg}` };
    }
  }
  return {
    all,
    dryRun,
    checkOnly,
    help,
    ...(base ? { base } : {}),
    ...(milestone ? { milestone } : {}),
  };
}

function cleanChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  if (typeof next.NODE_OPTIONS === "string" && next.NODE_OPTIONS.includes("tsx")) {
    const cleaned = next.NODE_OPTIONS.replace(
      /--(?:import|loader|require)(?:=|\s+)(?:"[^"]*tsx[^"]*"|'[^']*tsx[^']*'|\S*tsx\S*)/g,
      "",
    ).trim();
    if (cleaned) next.NODE_OPTIONS = cleaned;
    else delete next.NODE_OPTIONS;
  }
  for (const key of Object.keys(next)) {
    if (key.startsWith("TSX_")) delete next[key];
  }
  return next;
}

function resolveCommandInvocation(
  cmd: string,
  args: readonly string[],
): { cmd: string; args: readonly string[]; windowsNpm: boolean } {
  if (cmd === "npx") {
    const [tool, ...toolArgs] = args;
    let entry: URL;
    switch (tool) {
      case "vitest":
        entry = new URL("vitest.mjs", import.meta.resolve("vitest/package.json"));
        break;
      case "tsx":
        entry = new URL(import.meta.resolve("tsx/cli"));
        break;
      case "biome":
        entry = new URL(import.meta.resolve("@biomejs/biome/bin/biome"));
        break;
      default:
        throw new Error(`Unknown verification tool: ${tool}`);
    }
    return { cmd: process.execPath, args: [fileURLToPath(entry), ...toolArgs], windowsNpm: false };
  }
  const windowsNpm = process.platform === "win32" && cmd === "npm";
  return { cmd: windowsNpm ? "npm.cmd" : cmd, args, windowsNpm };
}

export function defaultCommandRunner(
  cmd: string,
  args: readonly string[],
  options: CommandRunnerOptions,
): CommandExecutionResult {
  const resolved = resolveCommandInvocation(cmd, args);
  const interactiveTty = Boolean(options.interactive && process.stdin.isTTY && process.stderr.isTTY);
  const res = spawnSync(resolved.cmd, resolved.args, {
    cwd: options.cwd,
    env: cleanChildEnv(options.env),
    encoding: "utf8",
    stdio: interactiveTty ? ["inherit", "pipe", "inherit"] : "pipe",
    windowsHide: true,
    shell: resolved.windowsNpm,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? errorMessage(res.error) : ""),
  };
}

const MAX_ASYNC_BUFFER_BYTES = 16 * 1024 * 1024;

export async function defaultAsyncCommandRunner(
  cmd: string,
  args: readonly string[],
  options: CommandRunnerOptions,
): Promise<CommandExecutionResult> {
  const resolved = resolveCommandInvocation(cmd, args);
  const interactiveTty = Boolean(options.interactive && process.stdin.isTTY && process.stderr.isTTY);
  return await new Promise<CommandExecutionResult>((resolve) => {
    const child = spawn(resolved.cmd, resolved.args, {
      cwd: options.cwd,
      env: cleanChildEnv(options.env),
      stdio: interactiveTty ? ["inherit", "pipe", "inherit"] : "pipe",
      windowsHide: true,
      shell: resolved.windowsNpm,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (exitCode: number | null, fallbackErr = "") => {
      if (settled) return;
      settled = true;
      resolve({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: stderrChunks.length > 0 ? Buffer.concat(stderrChunks).toString("utf8") : fallbackErr,
      });
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_ASYNC_BUFFER_BYTES) return;
      const slice = chunk.subarray(0, MAX_ASYNC_BUFFER_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_ASYNC_BUFFER_BYTES) return;
      const slice = chunk.subarray(0, MAX_ASYNC_BUFFER_BYTES - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.once("error", (err) => finish(null, errorMessage(err)));
    child.once("close", (code) => finish(code));
  });
}

function parseJsonTail(text: string): Record<string, unknown> | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]!) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {}
  }
  try {
    const parsed = JSON.parse(text.trim()) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ParsedVitestOutcome {
  readonly status: ReceiptStatus;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly passed: number | null;
  readonly skipped: number | null;
}

interface TargetedVitestOutcome {
  readonly status: ReceiptStatus;
  readonly exitCode: number | null;
  readonly summary: string;
  readonly matchedTests: readonly string[];
}

interface ParsedAssertionRecord {
  readonly fullName: string;
  readonly title: string;
  readonly status: string;
}

function failExitCode(exitCode: number | null): number {
  return exitCode !== null && exitCode !== 0 ? exitCode : 1;
}

function classifyTargetedVitestJson(
  rawJson: unknown,
  res: CommandExecutionResult,
  testNamePattern: string,
): TargetedVitestOutcome {
  if (!isRecord(rawJson) || !Array.isArray(rawJson.testResults)) {
    return {
      status: "fail",
      exitCode: failExitCode(res.exitCode),
      summary: `targeted="${testNamePattern}": unparseable Vitest JSON report`,
      matchedTests: [],
    };
  }

  let suiteFailed = false;
  const assertions: ParsedAssertionRecord[] = [];
  for (const suite of rawJson.testResults) {
    if (!isRecord(suite) || !Array.isArray(suite.assertionResults)) {
      return {
        status: "fail",
        exitCode: failExitCode(res.exitCode),
        summary: `targeted="${testNamePattern}": malformed suite in Vitest JSON report`,
        matchedTests: [],
      };
    }
    if (suite.status === "failed") suiteFailed = true;
    for (const item of suite.assertionResults) {
      if (!isRecord(item) || typeof item.status !== "string") {
        return {
          status: "fail",
          exitCode: failExitCode(res.exitCode),
          summary: `targeted="${testNamePattern}": malformed assertion in Vitest JSON report`,
          matchedTests: [],
        };
      }
      const rawFull = typeof item.fullName === "string" ? item.fullName.trim() : "";
      const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
      if (!rawFull && !rawTitle) {
        return {
          status: "fail",
          exitCode: failExitCode(res.exitCode),
          summary: `targeted="${testNamePattern}": assertion missing test name in Vitest JSON report`,
          matchedTests: [],
        };
      }
      assertions.push({
        fullName: rawFull || rawTitle,
        title: rawTitle || rawFull,
        status: item.status,
      });
    }
  }

  const matched: ParsedAssertionRecord[] = [];
  const unmatched: ParsedAssertionRecord[] = [];
  for (const assertion of assertions) {
    if (assertion.fullName.includes(testNamePattern) || assertion.title.includes(testNamePattern)) {
      matched.push(assertion);
    } else {
      unmatched.push(assertion);
    }
  }

  const matchedPassed = matched.filter((a) => a.status === "passed");
  const matchedFailed = matched.filter((a) => a.status === "failed");
  const matchedSkipped = matched.filter((a) => a.status === "skipped" || a.status === "pending" || a.status === "todo");
  const matchedOther = matched.filter((a) => !["passed", "failed", "skipped", "pending", "todo"].includes(a.status));
  const otherFailed = unmatched.filter((a) => a.status === "failed");
  const filteredOut = unmatched.filter(
    (a) => a.status === "skipped" || a.status === "pending" || a.status === "todo",
  ).length;
  const failedTotal =
    (typeof rawJson.numFailedTests === "number" ? rawJson.numFailedTests : 0) +
    (typeof rawJson.numFailedTestSuites === "number" ? rawJson.numFailedTestSuites : 0);
  const inconsistentPassedCount =
    typeof rawJson.numPassedTests === "number" && rawJson.numPassedTests < matchedPassed.length;

  if (
    res.exitCode !== 0 ||
    suiteFailed ||
    rawJson.success === false ||
    failedTotal > 0 ||
    matchedFailed.length > 0 ||
    otherFailed.length > 0 ||
    matchedOther.length > 0 ||
    inconsistentPassedCount
  ) {
    return {
      status: "fail",
      exitCode: failExitCode(res.exitCode),
      summary: `targeted="${testNamePattern}": matched=${matched.length}, passed=${matchedPassed.length}, failed=${matchedFailed.length}, skipped=${matchedSkipped.length}, filteredOut=${filteredOut}`,
      matchedTests: [],
    };
  }

  if (matched.length === 0) {
    return {
      status: "fail",
      exitCode: 1,
      summary: `targeted="${testNamePattern}": missing requested test (filteredOut=${filteredOut})`,
      matchedTests: [],
    };
  }

  if (matchedSkipped.length > 0) {
    return {
      status: "skipped",
      exitCode: null,
      summary: `targeted="${testNamePattern}": skipped=${matchedSkipped.length}, passed=${matchedPassed.length}, filteredOut=${filteredOut}`,
      matchedTests: [],
    };
  }

  const matchedTests = matchedPassed.map((a) => (a.title.includes(testNamePattern) ? a.title : a.fullName));
  return {
    status: "pass",
    exitCode: 0,
    summary: `targeted="${testNamePattern}": passed=${matchedPassed.length}, failed=0, skipped=0, filteredOut=${filteredOut}`,
    matchedTests,
  };
}

function filterVitestReportByFiles(rawJson: unknown, relPaths: readonly string[]): Record<string, unknown> | null {
  if (!isRecord(rawJson) || !Array.isArray(rawJson.testResults)) return null;
  const normalizedTargets = new Set(relPaths.map((p) => p.replaceAll("\\", "/")));
  if (normalizedTargets.size === 0) return null;
  const matchedTargets = new Set<string>();
  const matchedSuites = rawJson.testResults.filter((suite) => {
    if (!isRecord(suite) || typeof suite.name !== "string") return false;
    const normalizedName = suite.name.replaceAll("\\", "/");
    let matched = false;
    for (const target of normalizedTargets) {
      if (normalizedName === target || normalizedName.endsWith(`/${target}`)) {
        matchedTargets.add(target);
        matched = true;
      }
    }
    return matched;
  });
  if (matchedSuites.length === 0 || matchedTargets.size !== normalizedTargets.size) return null;
  let numPassedTests = 0;
  let numFailedTests = 0;
  let numPendingTests = 0;
  let numFailedTestSuites = 0;
  for (const suite of matchedSuites) {
    if (!isRecord(suite) || !Array.isArray(suite.assertionResults)) return null;
    if (suite.status === "failed") numFailedTestSuites += 1;
    for (const item of suite.assertionResults) {
      if (!isRecord(item) || typeof item.status !== "string") return null;
      if (item.status === "passed") numPassedTests += 1;
      else if (item.status === "failed") numFailedTests += 1;
      else if (item.status === "skipped" || item.status === "pending" || item.status === "todo") numPendingTests += 1;
    }
  }
  return {
    numTotalTests: numPassedTests + numFailedTests + numPendingTests,
    numPassedTests,
    numFailedTests,
    numPendingTests,
    numFailedTestSuites,
    success: numFailedTests === 0 && numFailedTestSuites === 0,
    testResults: matchedSuites,
  };
}

async function runTargetedVitest(params: {
  readonly testFile: string;
  readonly testNamePattern: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly runCommand: AsyncCommandRunner;
  readonly cachedVitestReport?: unknown;
  readonly cachedVitestExitCode?: number | null;
}): Promise<TargetedVitestOutcome> {
  if (params.cachedVitestReport !== undefined) {
    const filtered = filterVitestReportByFiles(params.cachedVitestReport, [params.testFile]);
    if (filtered) {
      return classifyTargetedVitestJson(
        filtered,
        { exitCode: params.cachedVitestExitCode ?? 0, stdout: "", stderr: "" },
        params.testNamePattern,
      );
    }
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-verify-vitest-"));
  const outputFile = path.join(tmpDir, "vitest-report.json");
  try {
    const res = await params.runCommand(
      "npx",
      ["vitest", "run", params.testFile, "-t", params.testNamePattern, "--reporter=json", `--outputFile=${outputFile}`],
      { cwd: params.cwd, env: params.env },
    );
    let parsed: unknown = null;
    if (fs.existsSync(outputFile)) {
      try {
        parsed = JSON.parse(fs.readFileSync(outputFile, "utf8")) as unknown;
      } catch {
        return {
          status: "fail",
          exitCode: failExitCode(res.exitCode),
          summary: `targeted="${params.testNamePattern}": malformed Vitest JSON outputFile`,
          matchedTests: [],
        };
      }
    } else {
      parsed = parseJsonTail(res.stdout);
    }
    return classifyTargetedVitestJson(parsed, res, params.testNamePattern);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function extractSmokePassLine(stdout: string, sanitizeOptions: { repoRoot: string }): string | null {
  const lines = stripTerminalControls(stdout, { keepLayout: true })
    .split(/\r?\n/)
    .map((line) => sanitizeReceiptText(line.trim(), sanitizeOptions))
    .filter(Boolean);
  return lines.find((line) => /^PASS sgy-pilot smoke\b/.test(line) && line.includes("80x24")) ?? null;
}

function classifyVitestResult(res: CommandExecutionResult, requireNoSkipped: boolean): ParsedVitestOutcome {
  const json = parseJsonTail(res.stdout);
  if (json && typeof json.numPassedTests === "number" && typeof json.numFailedTests === "number") {
    const passed = json.numPassedTests;
    const failed = json.numFailedTests;
    const skipped = typeof json.numPendingTests === "number" ? json.numPendingTests : 0;
    const summary = `passed=${passed}, failed=${failed}, skipped=${skipped}`;
    if (res.exitCode !== 0 || failed > 0) {
      return { status: "fail", exitCode: res.exitCode === 0 ? 1 : res.exitCode, summary, passed, skipped };
    }
    if (passed === 0 || (requireNoSkipped && skipped > 0)) {
      return { status: "skipped", exitCode: null, summary, passed, skipped };
    }
    return { status: "pass", exitCode: 0, summary, passed, skipped };
  }

  const combined = stripTerminalControls(`${res.stdout}\n${res.stderr}`, { keepLayout: true });
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:Test Files|Tests|PASS|FAIL|✓|×|Duration)\b/.test(line));
  const summary = lines.slice(-12).join("\n") || "vitest completed";
  const testsLine =
    lines.find((line) => line.startsWith("Tests ")) ?? lines.find((line) => line.startsWith("Test Files "));
  const passedMatch = testsLine ? /(\d+)\s+passed/.exec(testsLine) : null;
  const skippedMatch = testsLine ? /(\d+)\s+skipped/.exec(testsLine) : null;
  const passed = passedMatch ? Number(passedMatch[1]) : null;
  const skipped = skippedMatch ? Number(skippedMatch[1]) : null;

  if (res.exitCode !== 0) {
    return { status: "fail", exitCode: res.exitCode, summary, passed, skipped };
  }
  if ((passed !== null && passed === 0) || (passed === null && skipped !== null && skipped > 0)) {
    return { status: "skipped", exitCode: null, summary, passed, skipped };
  }
  if (requireNoSkipped && skipped !== null && skipped > 0) {
    return { status: "skipped", exitCode: null, summary, passed, skipped };
  }
  return { status: "pass", exitCode: 0, summary, passed, skipped };
}

function buildHeadlessReceiptResult(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ok: Boolean(raw.ok),
    outcome: typeof raw.outcome === "string" ? raw.outcome : "unknown",
    status: typeof raw.status === "string" ? raw.status : undefined,
    stopReason: typeof raw.stopReason === "string" ? raw.stopReason : undefined,
    invariantFailures: Array.isArray(raw.invariantFailures) ? raw.invariantFailures.length : 0,
    ...(typeof raw.blockedBy === "string" ? { blockedBy: raw.blockedBy } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

function readPackageVersion(repoRoot: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as unknown;
    if (isRecord(parsed) && typeof parsed.version === "string") return parsed.version;
  } catch {}
  return manifest.version;
}

function formatUsage(): string {
  return [
    "Usage: npm run verify:live -- [--all] [--base <ref>] [--milestone <semver>] [--dry-run] [--check-only]",
    "",
    "Run offline verification first, then execute the union of required scenarios once each,",
    "atomically record sgy-receipt v1 blocks in docs/workflow/reviews/<milestone>.md, and revalidate.",
    "",
  ].join("\n");
}

interface ScenarioExecutionCache {
  readonly mcpProbe?: CommandExecutionResult;
  readonly smokePilot?: CommandExecutionResult;
  readonly vitestReport?: unknown;
  readonly vitestExitCode?: number | null;
  pilotScreenOutcomePromise?: Promise<TargetedVitestOutcome>;
}

const DEFAULT_SCENARIO_CONCURRENCY = 4;

async function executeScenario(params: {
  scenarioId: VerifyScenarioId;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  milestone: string;
  sgyVersion: string;
  gitHead: string;
  workingTreeHash: string;
  runCommand: AsyncCommandRunner;
  cache: ScenarioExecutionCache;
  ttyLock: AsyncLock;
}): Promise<ReceiptV1> {
  const spec = VERIFY_SCENARIOS[params.scenarioId];
  const platformLabel = `${params.platform}-${params.arch}`;
  const baseVersions = { sgy: params.sgyVersion, node: process.versions.node };
  const sanitizeOptions = { repoRoot: params.repoRoot };
  const receiptContext: ReceiptContext = {
    milestone: params.milestone,
    sgyVersion: params.sgyVersion,
    gitHead: params.gitHead,
    workingTreeHash: params.workingTreeHash,
    repoRoot: params.repoRoot,
  };

  if (spec.requiresPosixPty && params.platform === "win32") {
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: "unsupported",
      exitCode: null,
      result: {
        supported: false,
        reason: "Native Windows has no POSIX PTY relay; run on Linux or macOS to satisfy this route.",
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "mcp-probe") {
    const res =
      params.cache.mcpProbe ??
      (await params.runCommand("npm", ["run", "probe:mcp"], { cwd: params.repoRoot, env: params.env }));
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => sanitizeReceiptText(l.trim(), sanitizeOptions))
      .filter((l) => /^(?:ok|PASS|FAIL)\b/.test(l));
    const hasPassEvidence = lines.some((l) => l.startsWith("ok")) && lines.some((l) => l.startsWith("PASS"));
    const status = res.exitCode === 0 && hasPassEvidence ? "pass" : "fail";
    const exitCode = status === "pass" ? 0 : failExitCode(res.exitCode);
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status,
      exitCode,
      result: {
        reusedFromOfflineVerify: params.cache.mcpProbe !== undefined,
        lines,
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "agy-probe") {
    const res = await params.ttyLock.run(() =>
      params.runCommand("npx", ["tsx", "scripts/probe-agy.ts", "--check-files"], {
        cwd: params.repoRoot,
        env: params.env,
        interactive: true,
      }),
    );
    const parsed = parseJsonTail(res.stdout);
    const report = (
      parsed
        ? { ...parsed, exitCode: res.exitCode ?? 1 }
        : { exitCode: failExitCode(res.exitCode), error: "probe_output_unparseable" }
    ) as Awaited<ReturnType<typeof runAgyProbe>>;
    const built = buildAgyProbeReceipt(report, receiptContext, true);
    return { ...built, platform: platformLabel };
  }

  if (spec.id === "orchestrator-eval") {
    const res = await params.ttyLock.run(() =>
      params.runCommand("npx", ["tsx", "scripts/eval-orchestrator.ts", "--lifecycle"], {
        cwd: params.repoRoot,
        env: params.env,
        interactive: true,
      }),
    );
    const parsed = parseJsonTail(res.stdout);
    const report = (
      parsed
        ? { ...parsed, exitCode: res.exitCode ?? 1 }
        : { exitCode: failExitCode(res.exitCode), error: "eval_output_unparseable" }
    ) as OrchestratorEvalReport;
    const built = buildOrchestratorEvalReceipt(report, receiptContext, true);
    return { ...built, platform: platformLabel };
  }

  if (spec.id === "headless-lifecycle") {
    const recoveryOutcome = await runTargetedVitest({
      testFile: "tests/acp/protocol.test.ts",
      testNamePattern: "recovers from single and chained crashes",
      cwd: params.repoRoot,
      env: params.env,
      runCommand: params.runCommand,
      cachedVitestReport: params.cache.vitestReport,
      cachedVitestExitCode: params.cache.vitestExitCode,
    });
    if (recoveryOutcome.status !== "pass") {
      return createReceipt({
        milestone: params.milestone,
        scenarioId: spec.id,
        command: spec.commandLabel,
        platform: platformLabel,
        versions: baseVersions,
        gitHead: params.gitHead,
        workingTreeHash: params.workingTreeHash,
        status: recoveryOutcome.status,
        exitCode: recoveryOutcome.exitCode,
        result: {
          stage: "recovery-contract",
          recoveryTests: recoveryOutcome.matchedTests,
          summary: recoveryOutcome.summary,
        },
        sanitizeOptions,
      });
    }
    const res = await params.runCommand(
      "npx",
      ["tsx", "scripts/headless-runner.ts", "-p", "Reply with the single word OK.", "--json"],
      { cwd: params.repoRoot, env: params.env },
    );
    const parsed = parseJsonTail(res.stdout);
    const liveTurn = parsed ? buildHeadlessReceiptResult(parsed) : { error: "headless_output_unparseable" };
    const turnPassed =
      parsed !== null && liveTurn.ok === true && liveTurn.outcome === "success" && liveTurn.invariantFailures === 0;
    const status = res.exitCode === 3 ? "blocked" : res.exitCode === 0 && turnPassed ? "pass" : "fail";
    const exitCode = status === "pass" ? 0 : status === "blocked" ? 3 : failExitCode(res.exitCode);
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status,
      exitCode,
      result: {
        recovery: recoveryOutcome.summary,
        recoveryTests: recoveryOutcome.matchedTests,
        liveTurn,
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "headless-persistence") {
    const [persistOutcome, resumeOutcome] = await Promise.all([
      runTargetedVitest({
        testFile: "tests/e2e/cli-process.test.ts",
        testNamePattern: "starts in an isolated temp state home",
        cwd: params.repoRoot,
        env: params.env,
        runCommand: params.runCommand,
        cachedVitestReport: params.cache.vitestReport,
        cachedVitestExitCode: params.cache.vitestExitCode,
      }),
      runTargetedVitest({
        testFile: "tests/acp/protocol.test.ts",
        testNamePattern: "restores saved model, effort, and mode",
        cwd: params.repoRoot,
        env: params.env,
        runCommand: params.runCommand,
        cachedVitestReport: params.cache.vitestReport,
        cachedVitestExitCode: params.cache.vitestExitCode,
      }),
    ]);
    const combinedStatus: ReceiptStatus =
      persistOutcome.status === "pass" && resumeOutcome.status === "pass"
        ? "pass"
        : persistOutcome.status === "fail" || resumeOutcome.status === "fail"
          ? "fail"
          : "skipped";
    const combinedExit =
      combinedStatus === "pass"
        ? 0
        : combinedStatus === "skipped"
          ? null
          : persistOutcome.exitCode || resumeOutcome.exitCode || 1;
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: combinedStatus,
      exitCode: combinedExit,
      result: {
        headlessStateIsolation: persistOutcome.summary,
        headlessStateIsolationTests: persistOutcome.matchedTests,
        resumePersistence: resumeOutcome.summary,
        resumePersistenceTests: resumeOutcome.matchedTests,
      },
      sanitizeOptions,
    });
  }

  const ptyEnv: NodeJS.ProcessEnv = spec.requiresPosixPty ? { ...params.env, SGY_REQUIRE_PTY: "1" } : params.env;
  const getPilotScreenOutcome = (): Promise<TargetedVitestOutcome> => {
    if (!params.cache.pilotScreenOutcomePromise) {
      params.cache.pilotScreenOutcomePromise = runTargetedVitest({
        testFile: "tests/e2e/cli-process.test.ts",
        testNamePattern: "semantic xterm cell regions",
        cwd: params.repoRoot,
        env: ptyEnv,
        runCommand: params.runCommand,
        cachedVitestReport: params.cache.vitestReport,
        cachedVitestExitCode: params.cache.vitestExitCode,
      });
    }
    return params.cache.pilotScreenOutcomePromise;
  };

  if (spec.id === "pilot-screens") {
    const smokeRes =
      params.cache.smokePilot ??
      (await params.runCommand("npm", ["run", "smoke:pilot"], { cwd: params.repoRoot, env: ptyEnv }));
    if (smokeRes.stdout.includes("SKIP sgy-pilot smoke")) {
      return createReceipt({
        milestone: params.milestone,
        scenarioId: spec.id,
        command: spec.commandLabel,
        platform: platformLabel,
        versions: baseVersions,
        gitHead: params.gitHead,
        workingTreeHash: params.workingTreeHash,
        status: "skipped",
        exitCode: null,
        result: { summary: smokeRes.stdout.trim() },
        sanitizeOptions,
      });
    }
    if (smokeRes.exitCode !== 0) {
      return createReceipt({
        milestone: params.milestone,
        scenarioId: spec.id,
        command: spec.commandLabel,
        platform: platformLabel,
        versions: baseVersions,
        gitHead: params.gitHead,
        workingTreeHash: params.workingTreeHash,
        status: "fail",
        exitCode: smokeRes.exitCode,
        result: { stage: "smoke:pilot", summary: smokeRes.stderr.trim() || smokeRes.stdout.trim() },
        sanitizeOptions,
      });
    }
    const smokeSummary = extractSmokePassLine(smokeRes.stdout, sanitizeOptions);
    if (!smokeSummary) {
      return createReceipt({
        milestone: params.milestone,
        scenarioId: spec.id,
        command: spec.commandLabel,
        platform: platformLabel,
        versions: baseVersions,
        gitHead: params.gitHead,
        workingTreeHash: params.workingTreeHash,
        status: "fail",
        exitCode: 1,
        result: {
          stage: "smoke:pilot",
          summary: smokeRes.stdout.trim() || "smoke:pilot output missing 80x24 pass line",
        },
        sanitizeOptions,
      });
    }
    const outcome = await getPilotScreenOutcome();
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: outcome.status,
      exitCode: outcome.exitCode,
      result: {
        reusedSmokeFromOfflineVerify: params.cache.smokePilot !== undefined,
        smoke: smokeSummary,
        matchedTests: outcome.matchedTests,
        summary: outcome.summary,
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "pilot-screens-compact") {
    const reused = params.cache.pilotScreenOutcomePromise !== undefined;
    const outcome = await getPilotScreenOutcome();
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: outcome.status,
      exitCode: outcome.exitCode,
      result: {
        reusedPilotScreensRun: reused,
        matchedTests: outcome.matchedTests,
        summary: outcome.summary,
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "pilot-diff") {
    const outcome = await runTargetedVitest({
      testFile: "tests/e2e/cli-process.test.ts",
      testNamePattern: "disposable /diff overlay",
      cwd: params.repoRoot,
      env: ptyEnv,
      runCommand: params.runCommand,
      cachedVitestReport: params.cache.vitestReport,
      cachedVitestExitCode: params.cache.vitestExitCode,
    });
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: outcome.status,
      exitCode: outcome.exitCode,
      result: {
        matchedTests: outcome.matchedTests,
        summary: outcome.summary,
      },
      sanitizeOptions,
    });
  }

  const suiteFilesByScenario: Record<
    "policy-harness-tests" | "acp-offline-parsers" | "store-models" | "worktree-isolation",
    readonly string[]
  > = {
    "policy-harness-tests": ["tests/acp/subprocess-policy.test.ts"],
    "acp-offline-parsers": ["tests/acp/wire-parsers.test.ts", "tests/acp/quota.test.ts"],
    "store-models": ["tests/store/session-store.test.ts", "tests/store/persistence.test.ts"],
    "worktree-isolation": ["tests/input/workspace-and-util.test.ts"],
  };
  const targetFiles = suiteFilesByScenario[spec.id];
  if (params.cache.vitestReport !== undefined) {
    const filtered = filterVitestReportByFiles(params.cache.vitestReport, targetFiles);
    if (filtered) {
      const outcome = classifyVitestResult(
        { exitCode: params.cache.vitestExitCode ?? 0, stdout: JSON.stringify(filtered), stderr: "" },
        spec.requiresPosixPty,
      );
      return createReceipt({
        milestone: params.milestone,
        scenarioId: spec.id,
        command: spec.commandLabel,
        platform: platformLabel,
        versions: baseVersions,
        gitHead: params.gitHead,
        workingTreeHash: params.workingTreeHash,
        status: outcome.status,
        exitCode: outcome.exitCode,
        result: { summary: outcome.summary, reusedFromOfflineVerify: true },
        sanitizeOptions,
      });
    }
  }

  const res = await params.runCommand("npx", ["vitest", "run", ...targetFiles], { cwd: params.repoRoot, env: ptyEnv });
  const outcome = classifyVitestResult(res, spec.requiresPosixPty);
  return createReceipt({
    milestone: params.milestone,
    scenarioId: spec.id,
    command: spec.commandLabel,
    platform: platformLabel,
    versions: baseVersions,
    gitHead: params.gitHead,
    workingTreeHash: params.workingTreeHash,
    status: outcome.status,
    exitCode: outcome.exitCode,
    result: { summary: outcome.summary },
    sanitizeOptions,
  });
}

function writeRoutePlanSummary(stdout: WritableTextStream, plan: RoutePlan, reviewRelPath: string): void {
  stdout.write(`verify:live review file: ${reviewRelPath}\n`);
  stdout.write(`  areas: ${plan.areas.length > 0 ? plan.areas.join(", ") : "none (docs-only)"}\n`);
  stdout.write(`  scenarios: ${plan.scenarios.length > 0 ? plan.scenarios.join(", ") : "none"}\n`);
  if (plan.unmatchedExecutablePaths.length > 0) {
    stdout.write(`  unmatched executable paths: ${plan.unmatchedExecutablePaths.join(", ")}\n`);
  }
}

export async function runVerifyLive(argv: readonly string[], deps: VerifyLiveDeps = {}): Promise<number> {
  const repoRoot = deps.repoRoot ?? process.cwd();
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const runCommand: AsyncCommandRunner =
    deps.runCommandAsync ??
    (deps.runCommand ? async (cmd, args, opts) => deps.runCommand!(cmd, args, opts) : defaultAsyncCommandRunner);

  const parsed = parseVerifyLiveArgs(argv);
  if (parsed.error) {
    stderr.write(`verify:live: ${parsed.error}\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(formatUsage());
    return 0;
  }

  const sgyVersion = readPackageVersion(repoRoot);
  const milestone = parsed.milestone ?? sgyVersion;
  const reviewRelPath = `docs/workflow/reviews/${milestone}.md`;
  const reviewAbsPath = path.join(repoRoot, ...reviewRelPath.split("/"));

  const preCheck = await runGuardrailsDiffCheck({
    repoRoot,
    env,
    ...(parsed.base ? { base: parsed.base } : {}),
    allowStaleReceiptFiles: parsed.checkOnly ? undefined : new Set([reviewRelPath]),
  });

  if (!preCheck.comparison.ok) {
    stderr.write(`FAIL verify:live: ${preCheck.comparison.reason}\n  ${preCheck.comparison.instructions}\n`);
    return 2;
  }
  if (!preCheck.ok || !preCheck.workingTreeHash) {
    stderr.write(
      "FAIL verify:live: offline guardrail/receipt pre-check failed (stale receipts are only regenerated when no other failures exist)\n",
    );
    for (const f of preCheck.unapprovedFindings) {
      stderr.write(`  [${f.severity}] ${f.ruleId} (${f.path}): ${f.message}\n`);
    }
    for (const e of preCheck.overrideErrors) {
      stderr.write(`  [override] ${e.filePath}:${e.line}: ${e.message}\n`);
    }
    for (const r of preCheck.receiptValidation?.findings ?? []) {
      stderr.write(`  [receipt:${r.code}] ${r.filePath}:${r.line}: ${r.message}\n`);
    }
    if (preCheck.error) stderr.write(`  ${preCheck.error}\n`);
    return 1;
  }

  const plan = planVerificationRoutes(preCheck.changedFiles, { all: parsed.all });
  writeRoutePlanSummary(stdout, plan, reviewRelPath);

  if (plan.unmatchedExecutablePaths.length > 0) {
    stderr.write(
      `FAIL verify:live: unmatched executable path(s) must be classified in scripts/lib/verify-routes.ts: ${plan.unmatchedExecutablePaths.join(", ")}\n`,
    );
    return 1;
  }

  if (plan.scenarios.length === 0) {
    stdout.write("PASS verify:live: docs-only change requires no live verification routes\n");
    return 0;
  }

  if (parsed.dryRun) {
    return 0;
  }

  if (parsed.checkOnly) {
    const satisfaction = evaluateRouteSatisfaction({
      requiredScenarios: plan.scenarios,
      freshReceipts: (preCheck.receiptValidation?.freshReceipts ?? [])
        .filter((entry) => entry.filePath === reviewRelPath)
        .map((entry) => entry.receipt),
      historicalReceipts: (preCheck.receiptValidation?.historicalReceipts ?? [])
        .filter((entry) => entry.filePath === reviewRelPath)
        .map((entry) => entry.receipt),
      currentWorkingTreeHash: preCheck.workingTreeHash,
    });
    for (const entry of satisfaction.entries) {
      stdout.write(`  [${entry.state}] ${entry.scenarioId}: ${entry.detail}\n`);
    }
    return satisfaction.ok ? 0 : 1;
  }

  const vitestReportDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-verify-all-vitest-"));
  const vitestReportPath = path.join(vitestReportDir, "vitest-report.json");
  const testEnv: NodeJS.ProcessEnv = platform === "win32" ? env : { ...env, SGY_REQUIRE_PTY: "1" };

  try {
    const offlineDag: ReadonlyArray<{
      id: string;
      deps: readonly string[];
      cmd: string;
      args: string[];
      stepEnv: NodeJS.ProcessEnv;
      captureMcp?: boolean;
      captureSmoke?: boolean;
      captureVitest?: boolean;
    }> = [
      platform === "win32"
        ? { id: "lint", deps: [], cmd: "npx", args: ["biome", "lint"], stepEnv: env }
        : { id: "lint", deps: [], cmd: "npm", args: ["run", "lint"], stepEnv: env },
      { id: "typecheck", deps: [], cmd: "npm", args: ["run", "typecheck"], stepEnv: env },
      { id: "build", deps: [], cmd: "npm", args: ["run", "build"], stepEnv: env },
      {
        id: "test",
        deps: [],
        cmd: "npx",
        args: ["vitest", "run", "--reporter=default", "--reporter=json", `--outputFile=${vitestReportPath}`],
        stepEnv: testEnv,
        captureVitest: true,
      },
      { id: "probe:mcp", deps: ["build"], cmd: "npm", args: ["run", "probe:mcp"], stepEnv: env, captureMcp: true },
      {
        id: "smoke:pilot",
        deps: ["build"],
        cmd: "npm",
        args: ["run", "smoke:pilot"],
        stepEnv: env,
        captureSmoke: true,
      },
    ];

    let cachedMcpProbe: CommandExecutionResult | undefined;
    let cachedSmokePilot: CommandExecutionResult | undefined;
    let cachedVitestReport: unknown;
    let cachedVitestExitCode: number | null | undefined;

    const dagResult = await runDag(
      offlineDag,
      async (step) => {
        stdout.write(`verify:live offline [${step.id}]...\n`);
        const res = await runCommand(step.cmd, step.args, { cwd: repoRoot, env: step.stepEnv });
        if (step.captureMcp) cachedMcpProbe = res;
        if (step.captureSmoke) cachedSmokePilot = res;
        if (step.captureVitest) {
          cachedVitestExitCode = res.exitCode;
          if (fs.existsSync(vitestReportPath)) {
            try {
              cachedVitestReport = JSON.parse(fs.readFileSync(vitestReportPath, "utf8")) as unknown;
            } catch {}
          }
        }
        return res;
      },
      {
        concurrency: DEFAULT_SCENARIO_CONCURRENCY,
        shouldStopAfter: (_node, res) => res.exitCode !== 0,
      },
    );

    if (dagResult.failedNodeId !== undefined) {
      const failedRes = dagResult.results.get(dagResult.failedNodeId);
      stderr.write(
        `FAIL verify:live: offline step "${dagResult.failedNodeId}" failed (exit=${String(failedRes?.exitCode ?? null)})\n`,
      );
      if (failedRes?.stderr.trim()) stderr.write(`${failedRes.stderr.trim()}\n`);
      return 1;
    }

    const cache: ScenarioExecutionCache = {
      ...(cachedMcpProbe ? { mcpProbe: cachedMcpProbe } : {}),
      ...(cachedSmokePilot ? { smokePilot: cachedSmokePilot } : {}),
      ...(cachedVitestReport !== undefined
        ? { vitestReport: cachedVitestReport, vitestExitCode: cachedVitestExitCode }
        : {}),
    };
    const ttyLock = createAsyncLock();
    const gitHead = preCheck.comparison.target.headSha;
    const rawReceipts = await runWithConcurrency(plan.scenarios, DEFAULT_SCENARIO_CONCURRENCY, async (scenarioId) => {
      stdout.write(`verify:live scenario [${scenarioId}]...\n`);
      return await executeScenario({
        scenarioId,
        repoRoot,
        env,
        platform,
        arch,
        milestone,
        sgyVersion,
        gitHead,
        workingTreeHash: preCheck.workingTreeHash!,
        runCommand,
        cache,
        ttyLock,
      });
    });
    const generatedReceipts = rawReceipts.filter((r): r is ReceiptV1 => r !== undefined);

    const scheduledSet = new Set<string>(plan.scenarios);
    const pruneScenarioIds = new Set<string>();
    for (const stale of preCheck.receiptValidation?.staleAllowedReceipts ?? []) {
      if (stale.filePath === reviewRelPath && !scheduledSet.has(stale.receipt.scenarioId)) {
        pruneScenarioIds.add(stale.receipt.scenarioId);
      }
    }

    upsertReviewReceipts(reviewAbsPath, milestone, generatedReceipts, { pruneScenarioIds });
  } finally {
    fs.rmSync(vitestReportDir, { recursive: true, force: true });
  }

  const postCheck = await runGuardrailsDiffCheck({
    repoRoot,
    env,
    ...(parsed.base ? { base: parsed.base } : {}),
  });
  if (!postCheck.ok || !postCheck.workingTreeHash) {
    stderr.write("FAIL verify:live: post-write receipt revalidation failed\n");
    for (const r of postCheck.receiptValidation?.findings ?? []) {
      stderr.write(`  [receipt:${r.code}] ${r.filePath}:${r.line}: ${r.message}\n`);
    }
    if (postCheck.error) stderr.write(`  ${postCheck.error}\n`);
    return 1;
  }

  const satisfaction = evaluateRouteSatisfaction({
    requiredScenarios: plan.scenarios,
    freshReceipts: (postCheck.receiptValidation?.freshReceipts ?? [])
      .filter((entry) => entry.filePath === reviewRelPath)
      .map((entry) => entry.receipt),
    historicalReceipts: (postCheck.receiptValidation?.historicalReceipts ?? [])
      .filter((entry) => entry.filePath === reviewRelPath)
      .map((entry) => entry.receipt),
    currentWorkingTreeHash: postCheck.workingTreeHash,
  });

  for (const entry of satisfaction.entries) {
    stdout.write(`  [${entry.state}] ${entry.scenarioId}: ${entry.detail}\n`);
  }

  if (!satisfaction.ok) {
    const blocked = satisfaction.entries.some((entry) => entry.state === "blocked");
    stderr.write("FAIL verify:live: one or more required verification routes were not satisfied\n");
    return blocked ? 3 : 1;
  }

  stdout.write(
    `PASS verify:live: ${satisfaction.entries.length} required route(s) verified and recorded in ${reviewRelPath}\n`,
  );
  return 0;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  void runVerifyLive(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
