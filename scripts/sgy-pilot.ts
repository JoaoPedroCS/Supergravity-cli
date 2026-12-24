#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage } from "../src/util/guards.js";
import type { WritableTextStream } from "./lib/headless-redaction.js";
import { createPilotDriver, PilotError } from "./lib/pilot-driver.js";
import { startPilotMcpServer, type ReadableChunkStream, type WritableOutputStream } from "./lib/pilot-mcp.js";
import { callPilotSocket, PilotSocketError, startPilotDaemon } from "./lib/pilot-socket.js";
import { hasPython3 } from "./lib/pty-relay.js";
import { collectReceiptContext, createReceipt } from "./lib/receipts.js";

const PROMPT_READY_REGEX = "> +(?:\\/ *commands|\\? for help)";

export interface PilotCliDeps {
  stdin?: ReadableChunkStream;
  stdout?: WritableOutputStream;
  stderr?: WritableTextStream;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  signals?: readonly NodeJS.Signals[] | false;
  repoRoot?: string;
}

function formatUsage(): string {
  return [
    "Usage: sgy-pilot <command> [options]",
    "",
    "Internal persistent-PTY harness for Supergravity CLI (never published).",
    "",
    "Commands:",
    "  mcp [--idle-timeout <ms>]                                  Serve MCP JSON-RPC over stdio",
    "  daemon [--socket <path>] [--idle-timeout <ms>]             Serve JSON-RPC over a private Unix socket",
    "  call --socket <path> --method <name> [--params <json>]     Send one RPC to a running daemon",
    "  smoke                                                      Run compiled dist/cli.js PTY smoke",
    "",
  ].join("\n");
}

function parsePositiveIntFlag(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new PilotError("INVALID_PARAMS", `${flag} expects a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PilotError("INVALID_PARAMS", `${flag} expects a positive integer`);
  }
  return value;
}

function parseFlags(argv: readonly string[], valueFlags: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      throw new PilotError("INVALID_PARAMS", `Unexpected positional argument: ${token}`);
    }
    const eq = token.indexOf("=");
    const flag = eq === -1 ? token : token.slice(0, eq);
    if (!valueFlags.has(flag)) {
      throw new PilotError("INVALID_PARAMS", `Unknown option: ${flag}`);
    }
    if (eq !== -1) {
      out[flag] = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new PilotError("INVALID_PARAMS", `Option ${flag} requires a value`);
      }
      out[flag] = next;
      i += 1;
    }
  }
  return out;
}

async function runSmoke(deps: {
  stdout: WritableOutputStream;
  stderr: WritableTextStream;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  repoRoot?: string;
  receipt?: boolean;
}): Promise<number> {
  const writeReceiptOrText = async (
    status: "pass" | "fail" | "skipped" | "unsupported",
    exitCode: number | null,
    summary: string,
    useStderr = false,
    viewport?: { readonly cols: number; readonly rows: number },
  ): Promise<number> => {
    if (deps.receipt) {
      const context = await collectReceiptContext(deps.repoRoot ?? process.cwd(), deps.env);
      const receipt = createReceipt({
        milestone: context.milestone,
        scenarioId: "pilot-smoke",
        command: "npm run smoke:pilot",
        platform: `${deps.platform}-${process.arch}`,
        versions: { sgy: context.sgyVersion, node: process.versions.node },
        gitHead: context.gitHead,
        workingTreeHash: context.workingTreeHash,
        status,
        exitCode,
        result: {
          summary,
          ...(viewport ? { viewport } : {}),
        },
        sanitizeOptions: { repoRoot: context.repoRoot },
      });
      deps.stdout.write(`${JSON.stringify(receipt)}\n`);
    } else if (useStderr) {
      deps.stderr.write(`${summary}\n`);
    } else {
      deps.stdout.write(`${summary}\n`);
    }
    return exitCode ?? 1;
  };

  const isPosix = deps.platform !== "win32";
  if (!isPosix) {
    return await writeReceiptOrText(
      "unsupported",
      deps.receipt ? null : 0,
      "SKIP sgy-pilot smoke: native Windows has no POSIX PTY relay; retain the Windows manual checks in docs/MANUAL-TESTS.html",
    );
  }

  if (!hasPython3(deps.env)) {
    if (deps.env.SGY_REQUIRE_PTY === "1") {
      return await writeReceiptOrText(
        "fail",
        1,
        "FAIL sgy-pilot smoke: python3 is required when SGY_REQUIRE_PTY=1",
        true,
      );
    }
    return await writeReceiptOrText("skipped", deps.receipt ? null : 0, "SKIP sgy-pilot smoke: python3 is unavailable");
  }

  const driver = createPilotDriver({
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    baseEnv: deps.env,
  });

  try {
    const launched = await driver.launch({
      target: "dist",
      cols: 80,
      rows: 24,
      term: "xterm-256color",
      startupTimeoutMs: 15_000,
    });
    const sessionId = launched.sessionId;
    await driver.waitForText({
      sessionId,
      regex: PROMPT_READY_REGEX,
      timeoutMs: 10_000,
    });

    const draftMark = await driver.sendKeys({ sessionId, text: "smoke-ping" });
    await driver.waitForText({
      sessionId,
      text: "smoke-ping",
      afterMark: draftMark.mark,
      timeoutMs: 10_000,
    });

    const snap = await driver.snapshot({ sessionId });
    if (!snap.text.includes("smoke-ping")) {
      throw new PilotError("ASSERTION_FAILED", "Smoke snapshot missing typed draft");
    }

    const clearMark = await driver.sendKeys({ sessionId, keys: ["Ctrl+C"] });
    await driver.waitForText({
      sessionId,
      regex: PROMPT_READY_REGEX,
      afterMark: clearMark.mark,
      timeoutMs: 5_000,
    });
    const exitPromptMark = await driver.sendKeys({ sessionId, keys: ["Ctrl+C"] });
    await driver.waitForText({
      sessionId,
      text: "Press Ctrl+C again",
      afterMark: exitPromptMark.mark,
      timeoutMs: 5_000,
    });
    await driver.sendKeys({ sessionId, keys: ["Ctrl+C"] });

    const exitReport = await driver.assertCleanExit({
      sessionId,
      expectedCode: 130,
      expectAltScreen: true,
      expectMouse: true,
      checkAttrs: true,
      timeoutMs: 10_000,
    });

    if (fs.existsSync(launched.stateDir) || fs.existsSync(launched.cwd)) {
      throw new PilotError("ASSERTION_FAILED", "Temporary smoke state or workspace was not removed after clean exit");
    }

    return await writeReceiptOrText(
      "pass",
      0,
      `PASS sgy-pilot smoke (dist/cli.js, exit=${exitReport.code}, ${snap.cols}x${snap.rows})`,
      false,
      { cols: snap.cols, rows: snap.rows },
    );
  } catch (error) {
    return await writeReceiptOrText("fail", 1, `FAIL sgy-pilot smoke: ${errorMessage(error)}`, true);
  } finally {
    await driver.disposeAll();
  }
}

export async function runPilotCli(argv: readonly string[], deps: PilotCliDeps = {}): Promise<number> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const signals = deps.signals === undefined ? (["SIGTERM", "SIGINT"] as const) : deps.signals;

  const command = argv[0];
  if (!command || command === "--help" || command === "-h") {
    stdout.write(formatUsage());
    return 0;
  }

  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    stdout.write(formatUsage());
    return 0;
  }

  try {
    if (command === "mcp") {
      const flags = parseFlags(rest, new Set(["--idle-timeout"]));
      const defaultIdleTimeoutMs =
        flags["--idle-timeout"] !== undefined
          ? parsePositiveIntFlag("--idle-timeout", flags["--idle-timeout"])
          : undefined;
      const server = startPilotMcpServer({
        input: stdin,
        output: stdout,
        stderr,
        signals,
        driverOptions: {
          ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
          baseEnv: env,
          ...(defaultIdleTimeoutMs !== undefined ? { defaultIdleTimeoutMs } : {}),
        },
      });
      await server.closed;
      return 0;
    }

    if (command === "daemon") {
      const flags = parseFlags(rest, new Set(["--socket", "--idle-timeout"]));
      const idleTimeoutMs =
        flags["--idle-timeout"] !== undefined
          ? parsePositiveIntFlag("--idle-timeout", flags["--idle-timeout"])
          : undefined;
      const daemon = await startPilotDaemon({
        ...(flags["--socket"] !== undefined ? { socketPath: flags["--socket"] } : {}),
        ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
        signals,
        stderr,
        driverOptions: {
          ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
          baseEnv: env,
          ...(idleTimeoutMs !== undefined ? { defaultIdleTimeoutMs: idleTimeoutMs } : {}),
        },
      });
      stdout.write(`${JSON.stringify({ socketPath: daemon.socketPath, pid: process.pid })}\n`);
      await daemon.closed;
      return 0;
    }

    if (command === "call") {
      const flags = parseFlags(rest, new Set(["--socket", "--method", "--params", "--timeout"]));
      const socketPath = flags["--socket"];
      const method = flags["--method"];
      if (!socketPath || !method) {
        stderr.write("sgy-pilot call requires --socket <path> and --method <name>\n");
        return 2;
      }
      let params: unknown = {};
      if (flags["--params"] !== undefined) {
        try {
          params = JSON.parse(flags["--params"]);
        } catch (error) {
          stderr.write(`Invalid --params JSON: ${errorMessage(error)}\n`);
          return 2;
        }
      }
      const timeoutMs =
        flags["--timeout"] !== undefined ? parsePositiveIntFlag("--timeout", flags["--timeout"]) : undefined;
      const result = await callPilotSocket(socketPath, method, params, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }

    if (command === "smoke") {
      let receipt = false;
      for (const arg of rest) {
        if (arg === "--receipt" && !receipt) {
          receipt = true;
        } else {
          throw new PilotError("INVALID_PARAMS", `Unknown option: ${arg}`);
        }
      }
      return await runSmoke({
        stdout,
        stderr,
        env,
        platform,
        receipt,
        ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
      });
    }

    stderr.write(`Unknown sgy-pilot command: ${command}\n${formatUsage()}`);
    return 2;
  } catch (error) {
    const code = error instanceof PilotError || error instanceof PilotSocketError ? error.code : "INTERNAL_ERROR";
    stderr.write(`${JSON.stringify({ error: { code, message: errorMessage(error) } })}\n`);
    return error instanceof PilotError && error.code === "INVALID_PARAMS" ? 2 : 1;
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  void runPilotCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
