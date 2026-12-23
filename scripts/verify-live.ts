#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../package.json" with { type: "json" };
import { errorMessage, isRecord } from "../src/util/guards.js";
import { runGuardrailsDiffCheck } from "./lib/guardrails-diff.js";
import type { WritableTextStream } from "./lib/headless-redaction.js";
import { READINESS_MIN_DELEGATED } from "./lib/delegation-score.js";
import {
  createReceipt,
  sanitizeReceiptText,
  upsertReviewReceipts,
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

export interface CommandExecutionResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => CommandExecutionResult;

export interface VerifyLiveDeps {
  readonly repoRoot?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly stdout?: WritableTextStream;
  readonly stderr?: WritableTextStream;
  readonly runCommand?: CommandRunner;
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

function defaultCommandRunner(
  cmd: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): CommandExecutionResult {
  const isNpmOrNpxOnWin = process.platform === "win32" && (cmd === "npm" || cmd === "npx");
  const res = spawnSync(isNpmOrNpxOnWin ? `${cmd}.cmd` : cmd, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    windowsHide: true,
    shell: isNpmOrNpxOnWin,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    exitCode: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? errorMessage(res.error) : ""),
  };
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

function summarizeVitestOutput(stdout: string, stderr: string): { summary: string } {
  const combined = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:Test Files|Tests|PASS|FAIL|✓|×|Duration)\b/.test(line));
  return { summary: combined.slice(-12).join("\n") || "vitest completed" };
}

function buildOrchestratorReceiptResult(raw: Record<string, unknown>): Record<string, unknown> {
  const score = isRecord(raw.score) ? raw.score : null;
  const totals = score && isRecord(score.totals) ? score.totals : null;
  const cases = Array.isArray(raw.cases) ? raw.cases : [];
  const lifecycle = Array.isArray(raw.lifecycle) ? raw.lifecycle : undefined;
  return {
    profile: typeof raw.profile === "string" ? raw.profile : "unknown",
    agyVersion: typeof raw.agyVersion === "string" ? raw.agyVersion : "unknown",
    baseline: score
      ? {
          complete: Boolean(score.complete),
          denominator: typeof score.denominator === "number" ? score.denominator : 0,
          delegatedCount: typeof score.delegatedCount === "number" ? score.delegatedCount : 0,
          explicitSuccess: Boolean(score.explicitSuccess),
          completedDelegations: typeof totals?.completedDelegations === "number" ? totals.completedDelegations : 0,
          nativeSubagentCases: typeof totals?.nativeSubagentCases === "number" ? totals.nativeSubagentCases : 0,
          directEditCases: typeof totals?.directEditCases === "number" ? totals.directEditCases : 0,
        }
      : { complete: false, denominator: 0, delegatedCount: 0, explicitSuccess: false },
    readiness: score
      ? {
          ready: Boolean(score.ready),
          minDelegated: READINESS_MIN_DELEGATED,
          requiresExplicitSuccess: true,
        }
      : { ready: false, minDelegated: READINESS_MIN_DELEGATED, requiresExplicitSuccess: true },
    caseStatuses: cases
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .map((item) => ({
        id: typeof item.id === "string" ? item.id : "unknown",
        status: typeof item.status === "string" ? item.status : "unknown",
        blockedInput: Boolean(item.blockedInput),
      })),
    ...(lifecycle
      ? {
          lifecycle: lifecycle
            .filter((item): item is Record<string, unknown> => isRecord(item))
            .map((item) => ({
              id: typeof item.id === "string" ? item.id : "unknown",
              status: typeof item.status === "string" ? item.status : "unknown",
            })),
        }
      : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

function buildAgyProbeReceiptResult(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    version: typeof raw.version === "string" ? raw.version : "unknown",
    quota: isRecord(raw.quota) ? raw.quota : { state: "unknown" },
    remote: typeof raw.remote === "string" ? raw.remote : "unknown",
    commands: isRecord(raw.commands) ? raw.commands : undefined,
    fileChecks: isRecord(raw.fileChecks) ? { status: raw.fileChecks.status } : undefined,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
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

function classifyExitStatus(exitCode: number | null, blocked = false): ReceiptStatus {
  if (blocked || exitCode === 3) return "blocked";
  return exitCode === 0 ? "pass" : "fail";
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

function executeScenario(params: {
  scenarioId: VerifyScenarioId;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  milestone: string;
  sgyVersion: string;
  gitHead: string;
  workingTreeHash: string;
  runCommand: CommandRunner;
  cachedMcpProbe?: CommandExecutionResult;
}): ReceiptV1 {
  const spec = VERIFY_SCENARIOS[params.scenarioId];
  const platformLabel = `${params.platform}-${params.arch}`;
  const baseVersions = { sgy: params.sgyVersion, node: process.versions.node };
  const sanitizeOptions = { repoRoot: params.repoRoot };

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
      params.cachedMcpProbe ??
      params.runCommand("npm", ["run", "probe:mcp"], { cwd: params.repoRoot, env: params.env });
    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => sanitizeReceiptText(l.trim(), sanitizeOptions))
      .filter((l) => /^(?:ok|PASS|FAIL)\b/.test(l));
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: classifyExitStatus(res.exitCode),
      exitCode: res.exitCode,
      result: {
        reusedFromOfflineVerify: params.cachedMcpProbe !== undefined,
        lines,
      },
      sanitizeOptions,
    });
  }

  if (spec.id === "agy-probe") {
    const res = params.runCommand("npx", ["tsx", "scripts/probe-agy.ts", "--check-files"], {
      cwd: params.repoRoot,
      env: params.env,
    });
    const parsed = parseJsonTail(res.stdout);
    const agyVersion = parsed && typeof parsed.version === "string" ? parsed.version : undefined;
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: { ...baseVersions, ...(agyVersion ? { agy: agyVersion } : {}) },
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: classifyExitStatus(res.exitCode),
      exitCode: res.exitCode,
      result: parsed ? buildAgyProbeReceiptResult(parsed) : { error: "probe_output_unparseable" },
      sanitizeOptions,
    });
  }

  if (spec.id === "orchestrator-eval") {
    const res = params.runCommand("npx", ["tsx", "scripts/eval-orchestrator.ts", "--lifecycle"], {
      cwd: params.repoRoot,
      env: params.env,
    });
    const parsed = parseJsonTail(res.stdout);
    const agyVersion = parsed && typeof parsed.agyVersion === "string" ? parsed.agyVersion : undefined;
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: { ...baseVersions, ...(agyVersion ? { agy: agyVersion } : {}) },
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: classifyExitStatus(res.exitCode),
      exitCode: res.exitCode,
      result: parsed ? buildOrchestratorReceiptResult(parsed) : { error: "eval_output_unparseable" },
      sanitizeOptions,
    });
  }

  if (spec.id === "headless-lifecycle" || spec.id === "headless-persistence") {
    const res = params.runCommand(
      "npx",
      ["tsx", "scripts/headless-runner.ts", "-p", "Reply with the single word OK.", "--json"],
      { cwd: params.repoRoot, env: params.env },
    );
    const parsed = parseJsonTail(res.stdout);
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: classifyExitStatus(res.exitCode),
      exitCode: res.exitCode,
      result: parsed ? buildHeadlessReceiptResult(parsed) : { error: "headless_output_unparseable" },
      sanitizeOptions,
    });
  }

  if (spec.id === "pilot-screens") {
    const smokeRes = params.runCommand("npm", ["run", "smoke:pilot"], { cwd: params.repoRoot, env: params.env });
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
        exitCode: smokeRes.exitCode,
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
    const testRes = params.runCommand(
      "npx",
      ["vitest", "run", "tests/e2e/cli-process.test.ts", "-t", "semantic xterm cell regions"],
      { cwd: params.repoRoot, env: params.env },
    );
    return createReceipt({
      milestone: params.milestone,
      scenarioId: spec.id,
      command: spec.commandLabel,
      platform: platformLabel,
      versions: baseVersions,
      gitHead: params.gitHead,
      workingTreeHash: params.workingTreeHash,
      status: classifyExitStatus(testRes.exitCode),
      exitCode: testRes.exitCode,
      result: summarizeVitestOutput(testRes.stdout, testRes.stderr),
      sanitizeOptions,
    });
  }

  const vitestArgsByScenario: Record<
    | "policy-harness-tests"
    | "acp-offline-parsers"
    | "store-models"
    | "worktree-isolation"
    | "pilot-diff"
    | "pilot-screens-compact",
    string[]
  > = {
    "policy-harness-tests": ["vitest", "run", "tests/acp/subprocess-policy.test.ts"],
    "acp-offline-parsers": ["vitest", "run", "tests/acp/wire-parsers.test.ts", "tests/acp/quota.test.ts"],
    "store-models": ["vitest", "run", "tests/store/session-store.test.ts", "tests/store/persistence.test.ts"],
    "worktree-isolation": ["vitest", "run", "tests/input/workspace-and-util.test.ts"],
    "pilot-diff": ["vitest", "run", "tests/e2e/cli-process.test.ts", "-t", "disposable /diff overlay"],
    "pilot-screens-compact": ["vitest", "run", "tests/e2e/cli-process.test.ts", "-t", "40x12"],
  };

  const args = vitestArgsByScenario[spec.id];
  const res = params.runCommand("npx", args, { cwd: params.repoRoot, env: params.env });
  return createReceipt({
    milestone: params.milestone,
    scenarioId: spec.id,
    command: spec.commandLabel,
    platform: platformLabel,
    versions: baseVersions,
    gitHead: params.gitHead,
    workingTreeHash: params.workingTreeHash,
    status: classifyExitStatus(res.exitCode),
    exitCode: res.exitCode,
    result: summarizeVitestOutput(res.stdout, res.stderr),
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
  const runCommand = deps.runCommand ?? defaultCommandRunner;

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
      `FAIL verify:live: offline guardrail/receipt pre-check failed (stale receipts are only regenerated when no other failures exist)\n`,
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
      freshReceipts: (preCheck.receiptValidation?.freshReceipts ?? []).map((entry) => entry.receipt),
      historicalReceipts: (preCheck.receiptValidation?.historicalReceipts ?? []).map((entry) => entry.receipt),
      currentWorkingTreeHash: preCheck.workingTreeHash,
    });
    for (const entry of satisfaction.entries) {
      stdout.write(`  [${entry.state}] ${entry.scenarioId}: ${entry.detail}\n`);
    }
    return satisfaction.ok ? 0 : 1;
  }

  const offlineSteps: ReadonlyArray<{ name: string; cmd: string; args: string[]; captureMcp?: boolean }> = [
    ...(platform !== "win32" ? [{ name: "lint", cmd: "npm", args: ["run", "lint"] }] : []),
    { name: "typecheck", cmd: "npm", args: ["run", "typecheck"] },
    { name: "build", cmd: "npm", args: ["run", "build"] },
    { name: "test", cmd: "npm", args: ["test"] },
    { name: "probe:mcp", cmd: "npm", args: ["run", "probe:mcp"], captureMcp: true },
    { name: "smoke:pilot", cmd: "npm", args: ["run", "smoke:pilot"] },
  ];

  let cachedMcpProbe: CommandExecutionResult | undefined;
  for (const step of offlineSteps) {
    stdout.write(`verify:live offline [${step.name}]...\n`);
    const res = runCommand(step.cmd, step.args, { cwd: repoRoot, env });
    if (step.captureMcp) cachedMcpProbe = res;
    if (res.exitCode !== 0) {
      stderr.write(`FAIL verify:live: offline step "${step.name}" failed (exit=${String(res.exitCode)})\n`);
      if (res.stderr.trim()) stderr.write(`${res.stderr.trim()}\n`);
      return 1;
    }
  }

  const generatedReceipts: ReceiptV1[] = [];
  const gitHead = preCheck.comparison.target.headSha;
  for (const scenarioId of plan.scenarios) {
    stdout.write(`verify:live scenario [${scenarioId}]...\n`);
    const receipt = executeScenario({
      scenarioId,
      repoRoot,
      env,
      platform,
      arch,
      milestone,
      sgyVersion,
      gitHead,
      workingTreeHash: preCheck.workingTreeHash,
      runCommand,
      ...(scenarioId === "mcp-probe" && cachedMcpProbe ? { cachedMcpProbe } : {}),
    });
    generatedReceipts.push(receipt);
  }

  upsertReviewReceipts(reviewAbsPath, milestone, generatedReceipts);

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
    freshReceipts: (postCheck.receiptValidation?.freshReceipts ?? []).map((entry) => entry.receipt),
    historicalReceipts: (postCheck.receiptValidation?.historicalReceipts ?? []).map((entry) => entry.receipt),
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
