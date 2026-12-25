import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { methods } from "@agentclientprotocol/sdk/unstable";
import manifest from "../package.json" with { type: "json" };
import { checkAgyAvailability } from "../src/acp/agy-command.js";
import { createDebugLogger } from "../src/acp/debug-log.js";
import { MINIMUM_AGY_QUOTA_VERSION, probeAgyQuota } from "../src/acp/quota.js";
import { createDefaultRemoteControl } from "../src/acp/remote-control.js";
import type { RawNewSessionResponse } from "../src/acp/session-config.js";
import { AgyTransport } from "../src/acp/transport.js";
import { requireSessionId } from "../src/domain/ids.js";
import { loadLocalConfig } from "../src/store/local-config.js";
import { isRecord } from "../src/util/guards.js";
import { compareSemver } from "../src/util/semver.js";
import { compareAgyBaseline, compareCommands } from "./lib/agy-baseline.js";
import { runFileWriteChecks, type FileWriteCheckOptions } from "./lib/probe-workspace.js";
import { collectReceiptContext, createReceipt, type ReceiptContext, type ReceiptV1 } from "./lib/receipts.js";

export async function probeQuotaSummary(enabled: boolean, version?: string, spawnImpl = spawn) {
  if (!enabled) return { state: "disabled" };
  const comparison = version ? compareSemver(version, MINIMUM_AGY_QUOTA_VERSION) : null;
  if (comparison === null) return { state: "unknown_version" };
  if (comparison < 0) return { state: "too_old" };
  const probe = probeAgyQuota({ agyVersion: version, spawnImpl });
  const result = await probe.promise;
  if (!result.ok) return { state: result.error };
  const groups = result.snapshot.groups;
  return {
    state: "available",
    hasGroups: groups.length > 0,
    hasBuckets: groups.some((group) => group.buckets.length > 0),
    hasResetTime: groups.some((group) => group.buckets.some((bucket) => bucket.resetTime !== null)),
  };
}

export async function probeRemoteSummary(runner = createDefaultRemoteControl()) {
  try {
    return (await runner.status()).state;
  } catch (error) {
    return error instanceof Error && error.message === "agy remote-control timed out" ? "timeout" : "unavailable";
  } finally {
    runner.dispose();
  }
}

interface ProbeOptions {
  check?: typeof checkAgyAvailability;
  spawnFn?: typeof spawn;
  deadlineMs?: number;
  quotaEnabled?: boolean;
  remote?: typeof probeRemoteSummary;
  fileCheckOptions?: FileWriteCheckOptions;
}

class ProbeFailure extends Error {}

async function probeSession(cwd: string, { spawnFn = spawn, deadlineMs = 15_000 }: ProbeOptions) {
  const transport = new AgyTransport();
  const failure = Promise.withResolvers<never>();
  const received = Promise.withResolvers<void>();
  const commands = new Map<string, unknown>();
  let target: string | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function deadline(reason: string) {
    clearTimeout(timer);
    timer = setTimeout(() => failure.reject(new ProbeFailure(reason)), deadlineMs);
  }
  try {
    deadline("startup_timeout");
    const init = await Promise.race([
      failure.promise,
      transport.spawnAndInitialize({
        spawnFn,
        isolated: false,
        debugLogger: createDebugLogger({ enabled: false }),
        appVersion: manifest.version,
        isStopped: () => stopped,
        onUnexpectedExit: () => failure.reject(new ProbeFailure("transport_lost")),
        onRequestPermission: async () => {
          failure.reject(new ProbeFailure("blocked_input"));
          return { outcome: { outcome: "cancelled" } };
        },
        onSessionUpdate: ({ sessionId, update }) => {
          if (update?.sessionUpdate !== "available_commands_update" || (target && sessionId !== target)) return;
          commands.set(sessionId, update.availableCommands);
          if (sessionId === target) received.resolve();
        },
      }),
    ]);
    const session = await Promise.race([
      failure.promise,
      transport
        .requireConnection()
        .agent.request<RawNewSessionResponse>(methods.agent.session.new, { cwd, mcpServers: [] }),
    ]);
    target = requireSessionId(session.sessionId);
    deadline("commands_timeout");
    if (!commands.has(target)) await Promise.race([received.promise, failure.promise]);
    const comparison = compareCommands(commands.get(target));
    if (!comparison) throw new ProbeFailure("invalid_commands");
    return { ...compareAgyBaseline(init, session), commands: comparison };
  } finally {
    clearTimeout(timer);
    stopped = true;
    await transport.cancelInFlightAndStop(new Set(), 2000, () => {}, null);
  }
}

export async function runAgyProbe(argv: readonly string[], options: ProbeOptions = {}) {
  let checkFiles = false;
  let emitReceipt = false;
  for (const arg of argv) {
    if (arg === "--check-files" && !checkFiles) {
      checkFiles = true;
    } else if (arg === "--receipt" && !emitReceipt) {
      emitReceipt = true;
    } else {
      return { exitCode: 2, error: "invalid_invocation" };
    }
  }
  const quotaEnabled = options.quotaEnabled ?? loadLocalConfig().quotaEnabled;
  const availability = await (options.check ?? checkAgyAvailability)();
  if (!availability.ok) return { exitCode: 2, error: "preflight_failed" };
  const version = availability.version;
  const cwd = await mkdtemp(path.join(os.tmpdir(), "sgy-probe-"));
  try {
    const [acpRes, quotaRes, remoteRes, fileChecksRes] = await Promise.allSettled([
      probeSession(cwd, options),
      probeQuotaSummary(quotaEnabled, version, options.spawnFn),
      (options.remote ?? probeRemoteSummary)(),
      checkFiles
        ? runFileWriteChecks({
            ...(options.spawnFn ? { spawnFn: options.spawnFn } : {}),
            ...(version ? { agyVersion: version } : {}),
            ...options.fileCheckOptions,
          })
        : Promise.resolve(undefined),
    ]);
    if (acpRes.status === "rejected") throw acpRes.reason;
    if (quotaRes.status === "rejected") throw quotaRes.reason;
    if (remoteRes.status === "rejected") throw remoteRes.reason;
    if (fileChecksRes.status === "rejected") throw fileChecksRes.reason;
    const acp = acpRes.value;
    const quota = quotaRes.value;
    const remote = remoteRes.value;
    const fileChecks = fileChecksRes.value;
    const failed = ["error", "auth", "timeout"].includes(quota.state) || remote === "timeout";
    const exitCode =
      fileChecks?.status === "blocked_input" ? 3 : failed || (fileChecks && fileChecks.status !== "ok") ? 1 : 0;
    return {
      exitCode,
      version: version ?? "unknown",
      ...acp,
      quota,
      remote,
      ...(fileChecks ? { fileChecks } : {}),
    };
  } catch (error) {
    const reason = error instanceof ProbeFailure ? error.message : "probe_failed";
    return { exitCode: reason === "blocked_input" ? 3 : 1, version: version ?? "unknown", error: reason };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function buildAgyProbeReceipt(
  report: Awaited<ReturnType<typeof runAgyProbe>>,
  context: ReceiptContext,
  checkFiles = false,
): ReceiptV1 {
  const hasError = "error" in report && typeof report.error === "string" && report.error.length > 0;
  const fileChecksOk = "fileChecks" in report && isRecord(report.fileChecks) && report.fileChecks.status === "ok";
  const status =
    report.exitCode === 3
      ? "blocked"
      : report.exitCode === 0 && !hasError && (!checkFiles || fileChecksOk)
        ? "pass"
        : "fail";
  const exitCode = status === "pass" ? 0 : report.exitCode === 0 ? 1 : report.exitCode;
  const version = "version" in report && typeof report.version === "string" ? report.version : undefined;
  return createReceipt({
    milestone: context.milestone,
    scenarioId: checkFiles ? "agy-probe" : "agy-probe-basic",
    command: checkFiles ? "npm run probe:agy -- --check-files" : "npm run probe:agy",
    versions: {
      sgy: context.sgyVersion,
      node: process.versions.node,
      ...(version ? { agy: version } : {}),
    },
    gitHead: context.gitHead,
    workingTreeHash: context.workingTreeHash,
    status,
    exitCode,
    result: {
      version: version ?? "unknown",
      ...("quota" in report ? { quota: report.quota } : {}),
      ...("remote" in report ? { remote: report.remote } : {}),
      ...("commands" in report ? { commands: report.commands } : {}),
      ...("fileChecks" in report && report.fileChecks ? { fileChecks: { status: report.fileChecks.status } } : {}),
      ...("error" in report && report.error ? { error: report.error } : {}),
    },
    sanitizeOptions: { repoRoot: context.repoRoot },
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cliArgs = process.argv.slice(2);
  const wantReceipt = cliArgs.includes("--receipt");
  const report = await runAgyProbe(cliArgs).catch(() => ({ exitCode: 1, error: "probe_failed" }));
  process.exitCode = report.exitCode;
  if (wantReceipt) {
    const context = await collectReceiptContext();
    const receipt = buildAgyProbeReceipt(report, context, cliArgs.includes("--check-files"));
    process.exitCode = receipt.exitCode ?? 1;
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
