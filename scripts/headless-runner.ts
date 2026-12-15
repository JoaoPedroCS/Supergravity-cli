#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SessionStatus } from "../src/types/acp.js";
import { errorMessage } from "../src/util/guards.js";
import { stripTerminalControls } from "../src/util/terminal-text.js";
import {
  createNdjsonEmitter,
  mapDriverEventToHeadless,
  type HeadlessExitCode,
  type HeadlessOutcome,
  type HeadlessResultEvent,
} from "./lib/headless-events.js";
import {
  createBoundedStderrWriter,
  createHeadlessRedactor,
  DEFAULT_MAX_STDERR_BYTES,
  type WritableTextStream,
} from "./lib/headless-redaction.js";
import {
  createSessionDriver,
  SessionDriverError,
  type DriverBounds,
  type DriverOutputTarget,
  type DriverProcessTarget,
  type DriverSessionSettings,
  type DriverTurnResult,
  type SessionDriverOptions,
} from "./lib/session-driver.js";

export interface HeadlessCliArgs {
  prompt?: string;
  json: boolean;
  cwd?: string;
  model?: string;
  effort?: string;
  mode?: string;
  orchestrator: boolean;
  isolated: boolean;
  debug: boolean;
  help: boolean;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  maxOutputBytes?: number;
  maxStderrBytes?: number;
  errors: string[];
}

export interface HeadlessRunDeps {
  env?: NodeJS.ProcessEnv;
  cwdBase?: string | (() => string);
  stdout?: WritableTextStream & Partial<DriverOutputTarget>;
  stderr?: WritableTextStream;
  signals?: readonly NodeJS.Signals[] | false;
  processTarget?: DriverProcessTarget;
  bootstrapDeps?: SessionDriverOptions["bootstrapDeps"];
  now?: () => number;
  /** Optional extra diagnostic warnings (primarily for tests). */
  extraWarnings?: readonly string[];
}

function parsePositiveIntOption(flag: string, raw: string, errors: string[]): number | undefined {
  if (!/^\d+$/.test(raw)) {
    errors.push(`option '${flag}' expects a positive integer`);
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    errors.push(`option '${flag}' expects a positive integer`);
    return undefined;
  }
  return value;
}

const VALUE_FLAGS = new Set([
  "--cwd",
  "--model",
  "--effort",
  "--mode",
  "--timeout",
  "--startup-timeout",
  "--max-output-bytes",
  "--max-stderr-bytes",
]);

function assignValueFlag(parsed: HeadlessCliArgs, flag: string, val: string): void {
  switch (flag) {
    case "--cwd":
      parsed.cwd = val;
      return;
    case "--model":
      parsed.model = val;
      return;
    case "--effort":
      parsed.effort = val;
      return;
    case "--mode":
      parsed.mode = val;
      return;
    case "--timeout":
      parsed.timeoutMs = parsePositiveIntOption(flag, val, parsed.errors);
      return;
    case "--startup-timeout":
      parsed.startupTimeoutMs = parsePositiveIntOption(flag, val, parsed.errors);
      return;
    case "--max-output-bytes":
      parsed.maxOutputBytes = parsePositiveIntOption(flag, val, parsed.errors);
      return;
    case "--max-stderr-bytes":
      parsed.maxStderrBytes = parsePositiveIntOption(flag, val, parsed.errors);
      return;
  }
}

export function parseHeadlessArgs(argv: readonly string[]): HeadlessCliArgs {
  const parsed: HeadlessCliArgs = {
    json: false,
    orchestrator: false,
    isolated: false,
    debug: false,
    help: false,
    errors: [],
  };
  const seen = new Set<string>();

  const takeString = (canonical: string, raw: string | undefined, allowDashValue = false): string | undefined => {
    if (seen.has(canonical)) {
      parsed.errors.push(`option '${canonical}' was given more than once`);
      return undefined;
    }
    seen.add(canonical);
    if (raw === undefined || raw.length === 0 || (!allowDashValue && raw.startsWith("-"))) {
      parsed.errors.push(`option '${canonical}' requires a non-empty value`);
      return undefined;
    }
    return raw;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--orchestrator") {
      parsed.orchestrator = true;
    } else if (arg === "--isolated") {
      parsed.isolated = true;
    } else if (arg === "--debug") {
      parsed.debug = true;
    } else if (arg === "-h" || arg === "--help") {
      parsed.help = true;
    } else if (arg === "-p" || arg === "--prompt") {
      const next = argv[i + 1];
      const val = takeString("--prompt", next, true);
      if (next !== undefined) i += 1;
      if (val !== undefined) parsed.prompt = val;
    } else if (arg.startsWith("--prompt=") || arg.startsWith("-p=")) {
      const val = takeString("--prompt", arg.slice(arg.indexOf("=") + 1), true);
      if (val !== undefined) parsed.prompt = val;
    } else if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      const consumed = next !== undefined && !next.startsWith("-");
      const val = takeString(arg, consumed ? next : undefined);
      if (consumed) i += 1;
      if (val !== undefined) assignValueFlag(parsed, arg, val);
    } else {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : "";
      if (VALUE_FLAGS.has(flag)) {
        const val = takeString(flag, arg.slice(eq + 1), true);
        if (val !== undefined) assignValueFlag(parsed, flag, val);
      } else {
        parsed.errors.push(`unknown argument '${stripTerminalControls(arg)}'`);
      }
    }
  }

  if (!parsed.help && parsed.prompt === undefined && !seen.has("--prompt")) {
    parsed.errors.push("missing required option '-p <prompt>'");
  }

  return parsed;
}

const HEADLESS_USAGE = [
  "Internal headless runner (not part of the public sgy CLI).",
  "Usage: npm --silent run headless -- -p <prompt> [--json] [--cwd <dir>] [--model <id>] [--effort <level>] [--mode <id>] [--orchestrator]",
].join("\n");

function classifyDriverError(error: unknown): {
  exitCode: HeadlessExitCode;
  outcome: HeadlessOutcome;
  message: string;
} {
  const message = errorMessage(error);
  if (error instanceof SessionDriverError) {
    switch (error.code) {
      case "INVALID_CWD":
      case "INVALID_STATE":
      case "STARTUP_FAILED":
      case "SETTINGS_REJECTED":
        return { exitCode: 2, outcome: "preflight_failed", message };
      case "LOCAL_COMMAND_BLOCKED":
      case "UNADVERTISED_SLASH_COMMAND":
        return { exitCode: 1, outcome: "invariant_failure", message };
      case "STARTUP_TIMEOUT":
      case "WAIT_TIMEOUT":
        return { exitCode: 1, outcome: "timeout", message };
      case "STOPPED":
        return { exitCode: 1, outcome: "cancelled", message };
      case "NOT_STARTED":
        return { exitCode: 1, outcome: "runtime_error", message };
    }
  }
  return { exitCode: 1, outcome: "runtime_error", message };
}

function classifyTurnResult(
  turn: DriverTurnResult,
  invariantFailures: readonly string[],
): {
  ok: boolean;
  exitCode: HeadlessExitCode;
  outcome: HeadlessOutcome;
  blockedBy?: "permission" | "question";
  error?: string;
} {
  if (invariantFailures.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      outcome: "invariant_failure",
      error: invariantFailures.join("; "),
    };
  }
  if (turn.status === "waiting_input") {
    return {
      ok: false,
      exitCode: 3,
      outcome: "blocked_input",
      blockedBy: "question",
      error: "Session is waiting for user question input",
    };
  }
  if (turn.status === "waiting_approval") {
    return {
      ok: false,
      exitCode: 3,
      outcome: "blocked_input",
      blockedBy: "permission",
      error: "Session is waiting for permission approval",
    };
  }
  if (turn.status === "interrupted") {
    return {
      ok: false,
      exitCode: 1,
      outcome: "cancelled",
      error: turn.error ?? "Turn was cancelled",
    };
  }
  if (turn.status === "error") {
    return {
      ok: false,
      exitCode: 1,
      outcome: "runtime_error",
      error: turn.error ?? "Turn ended with error status",
    };
  }
  return { ok: true, exitCode: 0, outcome: "success" };
}

function buildDriverSettings(args: HeadlessCliArgs): DriverSessionSettings | undefined {
  const settings: DriverSessionSettings = {
    ...(args.model !== undefined ? { modelId: args.model } : {}),
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
    ...(args.mode !== undefined ? { modeId: args.mode } : {}),
    ...(args.orchestrator ? { role: "planner", orchestrator: { enabled: true } } : {}),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function buildDriverBounds(args: HeadlessCliArgs): DriverBounds | undefined {
  const bounds: DriverBounds = {
    ...(args.timeoutMs !== undefined ? { waitTimeoutMs: args.timeoutMs } : {}),
    ...(args.startupTimeoutMs !== undefined ? { startupTimeoutMs: args.startupTimeoutMs } : {}),
    ...(args.maxOutputBytes !== undefined ? { maxOutputBytes: args.maxOutputBytes } : {}),
  };
  return Object.keys(bounds).length > 0 ? bounds : undefined;
}

function asOutputTarget(stream: WritableTextStream & Partial<DriverOutputTarget>): DriverOutputTarget | undefined {
  if (typeof stream.on === "function" && typeof stream.removeListener === "function") {
    return stream as DriverOutputTarget;
  }
  return undefined;
}

export async function runHeadless(argv: readonly string[], deps: HeadlessRunDeps = {}): Promise<HeadlessExitCode> {
  const stdout = deps.stdout ?? process.stdout;
  const stderrStream = deps.stderr ?? process.stderr;
  const args = parseHeadlessArgs(argv);
  const redactor = createHeadlessRedactor();
  const stderr = createBoundedStderrWriter(stderrStream, redactor, args.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES);
  const emitter = args.json ? createNdjsonEmitter(stdout, redactor, deps.now) : null;

  if (args.help) {
    stderr.writeLine(HEADLESS_USAGE);
    return 0;
  }

  if (args.errors.length > 0) {
    const message = args.errors.join("; ");
    stderr.writeLine(`headless-runner: ${message}`);
    stderr.writeLine(HEADLESS_USAGE);
    emitter?.emitFinalResult({
      ok: false,
      exitCode: 2,
      outcome: "invalid_invocation",
      error: message,
    });
    return 2;
  }

  for (const warn of deps.extraWarnings ?? []) {
    stderr.writeLine(`warning: ${warn}`);
  }

  let effectiveSettings: HeadlessResultEvent["settings"];
  let latestUsage: HeadlessResultEvent["usage"];
  let sessionId: string | undefined;
  let turnId: number | undefined;
  let finalStatus: SessionStatus | undefined;
  let finalOutput: string | undefined;
  let outputTruncated: boolean | undefined;
  let outstandingChildTaskIds: string[] | undefined;
  const warnings: string[] = [];
  const invariantFailures: string[] = [];

  const settings = buildDriverSettings(args);
  const bounds = buildDriverBounds(args);
  const outputTarget = asOutputTarget(stdout);

  const driver = createSessionDriver({
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    ...(deps.cwdBase !== undefined ? { cwdBase: deps.cwdBase } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    isolated: args.isolated,
    debug: args.debug,
    ...(settings ? { settings } : {}),
    ...(bounds ? { bounds } : {}),
    ...(deps.signals !== undefined ? { signals: deps.signals } : {}),
    ...(deps.processTarget ? { processTarget: deps.processTarget } : {}),
    ...(outputTarget ? { outputStream: outputTarget } : {}),
    ...(deps.bootstrapDeps ? { bootstrapDeps: deps.bootstrapDeps } : {}),
    onRedact: (secret) => redactor.addSecret(secret),
    onEvent: (event) => {
      if (event.type === "started") {
        sessionId = event.sessionId;
        for (const w of event.warnings) {
          warnings.push(w);
          stderr.writeLine(`warning: ${w}`);
        }
      } else if (event.type === "settings_applied") {
        effectiveSettings = {
          modelId: event.modelId,
          effort: event.effort,
          modeId: event.modeId,
          ...(event.role ? { role: event.role } : {}),
          ...(event.orchestratorLink ? { orchestratorLink: event.orchestratorLink } : {}),
        };
      } else if (event.type === "usage") {
        latestUsage = {
          ...(event.turnUsage !== undefined ? { turnUsage: event.turnUsage } : {}),
          ...(event.sessionUsage !== undefined ? { sessionUsage: event.sessionUsage } : {}),
          ...(event.contextUsage !== undefined ? { contextUsage: event.contextUsage } : {}),
        };
      } else if (event.type === "invariant_failure") {
        invariantFailures.push(event.message);
      }
      emitter?.emit(mapDriverEventToHeadless(event));
    },
  });

  let exitCode: HeadlessExitCode = 1;
  let outcome: HeadlessOutcome = "runtime_error";
  let ok = false;
  let blockedBy: "permission" | "question" | undefined;
  let errorText: string | undefined;

  try {
    await driver.start();
    const turn = await driver.send(args.prompt!);
    sessionId = turn.sessionId;
    turnId = turn.turnId;
    finalStatus = turn.status;
    finalOutput = turn.output;
    outputTruncated = turn.outputTruncated;
    outstandingChildTaskIds = turn.outstandingChildTaskIds;

    const snapshot = driver.getSession(turn.sessionId);
    if (snapshot) {
      effectiveSettings = {
        modelId: snapshot.modelId,
        effort: snapshot.thoughtLevel,
        modeId: snapshot.modeId,
        ...(snapshot.role ? { role: snapshot.role } : {}),
        ...(snapshot.orchestratorLink ? { orchestratorLink: snapshot.orchestratorLink } : {}),
      };
      if (snapshot.turnUsage !== null || snapshot.contextUsage !== null || snapshot.sessionUsage) {
        latestUsage = {
          ...(snapshot.turnUsage !== null ? { turnUsage: snapshot.turnUsage } : {}),
          ...(snapshot.sessionUsage ? { sessionUsage: snapshot.sessionUsage } : {}),
          ...(snapshot.contextUsage !== null ? { contextUsage: snapshot.contextUsage } : {}),
        };
      }
    }

    const classified = classifyTurnResult(turn, invariantFailures);
    ok = classified.ok;
    exitCode = classified.exitCode;
    outcome = classified.outcome;
    blockedBy = classified.blockedBy;
    errorText = classified.error;
    if (errorText) {
      stderr.writeLine(`headless-runner: ${errorText}`);
    }
  } catch (error) {
    const classified = classifyDriverError(error);
    ok = false;
    exitCode = classified.exitCode;
    outcome = classified.outcome;
    errorText = classified.message;
    stderr.writeLine(`headless-runner: ${errorText}`);
  } finally {
    await driver.stop();
  }

  if (emitter) {
    emitter.emitFinalResult({
      ok,
      exitCode,
      outcome,
      ...(sessionId ? { sessionId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(finalStatus ? { status: finalStatus } : {}),
      ...(finalOutput !== undefined ? { output: finalOutput } : {}),
      ...(outputTruncated !== undefined ? { outputTruncated } : {}),
      ...(effectiveSettings ? { settings: effectiveSettings } : {}),
      ...(latestUsage ? { usage: latestUsage } : {}),
      ...(outstandingChildTaskIds ? { outstandingChildTaskIds } : {}),
      ...(blockedBy ? { blockedBy } : {}),
      ...(invariantFailures.length > 0 ? { invariantFailures } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(errorText ? { error: errorText } : {}),
    });
  } else if (finalOutput !== undefined && finalOutput.length > 0) {
    const redactedOutput = redactor.redactText(finalOutput);
    stdout.write(redactedOutput.endsWith("\n") ? redactedOutput : `${redactedOutput}\n`);
  }

  return exitCode;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function isDirectMainModule(): boolean {
  const entry = process.argv[1];
  try {
    return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectMainModule() || isMainModule()) {
  void runHeadless(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`headless-runner: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    });
}
