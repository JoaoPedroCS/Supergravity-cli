#!/usr/bin/env node
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STAGE_TIMEOUT_MS = 10_000;
const REQUIRED_TOOLS = ["delegate_task", "task_status", "task_cancel"];
const HEX_40_RE = /^[0-9a-f]{40}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const ZERO_GIT_HEAD = "0".repeat(40);
const ZERO_WORKING_TREE_HASH = "0".repeat(64);

function parseArgs(argv) {
  let useSrc = false;
  let emitReceipt = false;
  let rootArg = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--src") {
      useSrc = true;
    } else if (arg === "--receipt") {
      emitReceipt = true;
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      const value = arg === "--root" ? argv[++i] : arg.slice("--root=".length);
      if (!value || value.startsWith("--")) {
        console.log("FAIL args: --root requires a directory path");
        process.exit(2);
      }
      rootArg = value;
    } else {
      console.log(`FAIL args: unknown option ${arg}`);
      process.exit(2);
    }
  }
  return { useSrc, emitReceipt, rootArg };
}

const { useSrc, emitReceipt, rootArg } = parseArgs(process.argv.slice(2));
const root = rootArg ? path.resolve(rootArg) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, useSrc ? "src" : "dist");
const ext = useSrc ? "ts" : "js";
const modulePath = path.join(sourceRoot, "acp", `mcp-server.${ext}`);
const receiptLines = [];
function logLine(line) {
  if (emitReceipt) {
    if (/^(?:ok|PASS|FAIL)\b/.test(line)) receiptLines.push(line);
  } else {
    console.log(line);
  }
}

if (process.env.NODE_DEBUG) {
  // Node reads NODE_DEBUG at startup, so it cannot be turned off from here.
  console.log("FAIL env: unset NODE_DEBUG first (its tracing would print the bridge token)");
  process.exit(2);
}

let token = null;
let strip = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
function clean(value) {
  // Removing a control sequence can join two parts of the token. Redact the final text.
  const text = strip(String(value));
  return token ? text.replaceAll(token, "[redacted]") : text;
}

async function loadReceiptsModule() {
  const { tsImport } = await import("tsx/esm/api");
  return await tsImport("./lib/receipts.ts", import.meta.url);
}

async function writeReceiptOutput() {
  if (!emitReceipt) return;
  try {
    const receipts = await loadReceiptsModule();
    const context = await receipts.collectReceiptContext(root);
    if (!HEX_40_RE.test(context.gitHead) || context.gitHead === ZERO_GIT_HEAD) {
      throw new Error("unable to resolve git HEAD");
    }
    if (!HEX_64_RE.test(context.workingTreeHash) || context.workingTreeHash === ZERO_WORKING_TREE_HASH) {
      throw new Error("unable to compute workingTreeHash");
    }
    if (!process.exitCode && !receiptLines.some((line) => line.startsWith("PASS "))) {
      fail("run", "probe did not complete");
    }
    const exitCode = process.exitCode ?? 0;
    const receipt = receipts.createReceipt({
      milestone: context.milestone,
      scenarioId: useSrc ? "mcp-probe-src" : "mcp-probe",
      command: useSrc ? "node --import tsx scripts/mcp-probe.mjs --src" : "npm run probe:mcp",
      versions: { sgy: context.sgyVersion, node: process.versions.node },
      gitHead: context.gitHead,
      workingTreeHash: context.workingTreeHash,
      status: exitCode === 0 ? "pass" : "fail",
      exitCode,
      result: { lines: receiptLines, reusedFromOfflineVerify: false },
      sanitizeOptions: {
        repoRoot: context.repoRoot,
        ...(token ? { extraSecrets: [token] } : {}),
      },
    });
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`FAIL receipt: ${clean(detail)}`);
    process.exitCode = 1;
  }
}

function fail(stage, detail) {
  logLine(`FAIL ${stage}: ${clean(detail)}`);
  process.exitCode = 1;
}

async function main() {
  let mod;
  try {
    mod = await import(pathToFileURL(modulePath).href);
    const terminalText = await import(pathToFileURL(path.join(sourceRoot, "util", `terminal-text.${ext}`)).href);
    strip = (text) => terminalText.stripTerminalControls(text, { keepLayout: true });
  } catch (error) {
    fail(
      "load",
      `${modulePath}: ${error instanceof Error ? error.message : String(error)}${useSrc ? "" : " (run `npm run build` first)"}`,
    );
    return;
  }

  const events = [];
  const waiters = new Set();
  const notify = () => {
    for (const wake of [...waiters]) wake();
  };
  const server = new mod.OrchestratorMcpServer({
    toolOptions: { builderModel: "default", builderEffort: "medium", maxParallel: 1, availableModels: [] },
    onDelegateTask: () => ({ status: "error", error: "probe only" }),
    onEvent: (event) => {
      events.push(event);
      notify();
    },
  });
  await server.start();
  const entry = server.buildMcpServerEntry("probe");
  token = entry.env.find((item) => item.name === "SUPERGRAVITY_MCP_TOKEN")?.value ?? "";
  logLine(clean(`shim: ${entry.command} ${entry.args.join(" ")}`));
  logLine(`env:  ${entry.env.map((item) => item.name).join(", ")} (values not shown)`);

  const env = { ...process.env };
  for (const item of entry.env) env[item.name] = item.value;
  const shim = spawn(entry.command, entry.args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let exitInfo = null;
  shim.stdin.on("error", (error) => fail("stdin", error.message));
  shim.stderr.setEncoding("utf8");
  shim.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  shim.on("exit", (code, signal) => {
    exitInfo = signal ? `signal ${signal}` : `exit code ${code}`;
    notify();
  });
  shim.on("error", (error) => {
    exitInfo = `spawn error: ${error.message}`;
    notify();
  });

  const responses = new Map();
  let buffer = "";
  shim.stdout.setEncoding("utf8");
  shim.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          const message = JSON.parse(line);
          if (message.id !== undefined) {
            responses.set(message.id, message);
            notify();
          }
        } catch {
          logLine(`shim wrote a non-JSON line: ${clean(line).slice(0, 200)}`);
        }
      }
      newline = buffer.indexOf("\n");
    }
  });

  function send(message) {
    shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  async function until(check) {
    const immediate = check();
    if (immediate) return immediate;
    if (exitInfo) return null;
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiters.delete(onWake);
        resolve(check() ?? null);
      }, STAGE_TIMEOUT_MS);
      timer.unref?.();
      function onWake() {
        const value = check();
        if (value) {
          clearTimeout(timer);
          waiters.delete(onWake);
          resolve(value);
        } else if (exitInfo) {
          clearTimeout(timer);
          waiters.delete(onWake);
          resolve(null);
        }
      }
      waiters.add(onWake);
    });
  }

  async function run() {
    const connected = await until(() => events.find((event) => event.event === "connect"));
    if (!connected) return fail("connect", "the shim never authenticated to the bridge");
    if (connected.status !== "ok") return fail("connect", "the bridge rejected the shim's token");
    logLine("ok   connect");

    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", clientInfo: { name: "sgy-mcp-probe", version: "1" }, capabilities: {} },
    });
    const init = await until(() => responses.get(1));
    if (!init) return fail("initialize", "no answer");
    if (init.error) return fail("initialize", JSON.stringify(init.error));
    logLine(clean(`ok   initialize (asked 2025-06-18, server answered ${init.result?.protocolVersion})`));

    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    const list = await until(() => responses.get(2));
    if (!list) return fail("tools/list", "no answer");
    if (list.error) return fail("tools/list", JSON.stringify(list.error));
    const names = (list.result?.tools ?? []).map((tool) => tool.name);
    const missing = REQUIRED_TOOLS.filter((name) => !names.includes(name));
    if (missing.length > 0) {
      return fail("tools/list", `missing ${missing.join(", ")} (got: ${names.join(", ") || "none"})`);
    }
    logLine(clean(`ok   tools/list (${names.join(", ")})`));
    logLine(`PASS the shim reaches the bridge and lists ${REQUIRED_TOOLS.join(", ")}`);
  }

  try {
    await run();
  } finally {
    if (process.exitCode === 1) {
      if (exitInfo) logLine(clean(`shim ${exitInfo}`));
      if (stderr.trim()) logLine(`shim stderr:\n${clean(stderr.trim())}`);
    }
    shim.stdin.end();
    if (shim.exitCode === null) shim.kill();
    await server.close();
  }
}

try {
  await main();
} catch (error) {
  fail("run", error instanceof Error ? error.message : String(error));
}
await writeReceiptOutput();
