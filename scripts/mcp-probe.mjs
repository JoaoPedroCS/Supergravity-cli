#!/usr/bin/env node
// Probe the Custom Orchestrator bridge without agy or a live session.
//
// Starts its own OrchestratorMcpServer (its own random token, never printed), spawns the
// stdio shim exactly as `buildMcpServerEntry` describes it to agy (same command, args and
// env names), then speaks MCP to it: initialize, notifications/initialized, tools/list.
// It tells a shim-side failure (path, loader, env, auth, protocol) from agy never starting
// the shim: if this probe passes and the `--debug` log shows no `connect`, the shim was
// never started by agy.
//
// Everything it prints goes through `clean`: the token becomes `[redacted]` and terminal
// controls are dropped. It refuses to run under NODE_DEBUG, whose child_process tracing
// prints the shim's env (token included) before any of this code could intervene.
//
//   npm run build && node scripts/mcp-probe.mjs                  # the shim `sgy` gives agy (dist/)
//   node --import tsx scripts/mcp-probe.mjs --src                # the shim `npm run dev` gives agy
//   node scripts/mcp-probe.mjs --root <installed-package-root>   # an installed tarball's dist/ shim
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STAGE_TIMEOUT_MS = 10_000;
const REQUIRED_TOOLS = ["delegate_task", "task_status", "task_cancel"];

function parseArgs(argv) {
  let useSrc = false;
  let rootArg = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--src") {
      useSrc = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        console.log("FAIL args: --root requires a directory path");
        process.exit(2);
      }
      rootArg = next;
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const value = arg.slice("--root=".length);
      if (!value) {
        console.log("FAIL args: --root requires a directory path");
        process.exit(2);
      }
      rootArg = value;
    } else {
      console.log(`FAIL args: unknown option ${arg}`);
      process.exit(2);
    }
  }
  return { useSrc, rootArg };
}

const { useSrc, rootArg } = parseArgs(process.argv.slice(2));
const root = rootArg ? path.resolve(rootArg) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, useSrc ? "src" : "dist");
const ext = useSrc ? "ts" : "js";
const modulePath = path.join(sourceRoot, "acp", `mcp-server.${ext}`);

if (process.env.NODE_DEBUG) {
  // Node reads NODE_DEBUG at startup, so it cannot be turned off from here.
  console.log("FAIL env: unset NODE_DEBUG first (its tracing would print the bridge token)");
  process.exit(2);
}

let token = null;
let strip = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
/** Diagnostic text made safe to print: no token, no terminal controls. */
function clean(value) {
  // Removing a control sequence can join two parts of the token. Redact the final text.
  const text = strip(String(value));
  return token ? text.replaceAll(token, "[redacted]") : text;
}

function fail(stage, detail) {
  console.log(`FAIL ${stage}: ${clean(detail)}`);
  process.exitCode = 1;
}

let mod;
try {
  mod = await import(pathToFileURL(modulePath).href);
  const terminalText = await import(pathToFileURL(path.join(sourceRoot, "util", `terminal-text.${ext}`)).href);
  strip = (text) => terminalText.stripTerminalControls(text, { keepLayout: true });
} catch (error) {
  fail("load", `${modulePath}: ${error instanceof Error ? error.message : String(error)}${useSrc ? "" : " (run `npm run build` first)"}`);
  process.exit();
}

const events = [];
const server = new mod.OrchestratorMcpServer({
  toolOptions: { builderModel: "default", builderEffort: "medium", maxParallel: 1, availableModels: [] },
  onDelegateTask: () => ({ status: "error", error: "probe only" }),
  onEvent: (event) => events.push(event),
});
await server.start();
const entry = server.buildMcpServerEntry("probe");
token = entry.env.find((item) => item.name === "SUPERGRAVITY_MCP_TOKEN")?.value ?? "";
console.log(clean(`shim: ${entry.command} ${entry.args.join(" ")}`));
console.log(`env:  ${entry.env.map((item) => item.name).join(", ")} (values not shown)`);

const env = { ...process.env };
for (const item of entry.env) env[item.name] = item.value;
const shim = spawn(entry.command, entry.args, { env, stdio: ["pipe", "pipe", "pipe"] });
let stderr = "";
let exitInfo = null;
shim.stderr.setEncoding("utf8");
shim.stderr.on("data", (chunk) => {
  stderr += chunk;
});
shim.on("exit", (code, signal) => {
  exitInfo = signal ? `signal ${signal}` : `exit code ${code}`;
});
shim.on("error", (error) => {
  exitInfo = `spawn error: ${error.message}`;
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
        if (message.id !== undefined) responses.set(message.id, message);
      } catch {
        console.log(`shim wrote a non-JSON line: ${clean(line).slice(0, 200)}`);
      }
    }
    newline = buffer.indexOf("\n");
  }
});

function send(message) {
  shim.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

async function until(check) {
  const deadline = Date.now() + STAGE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    if (exitInfo) return null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return null;
}

async function run() {
  const connected = await until(() => events.find((event) => event.event === "connect"));
  if (!connected) return fail("connect", "the shim never authenticated to the bridge");
  if (connected.status !== "ok") return fail("connect", "the bridge rejected the shim's token");
  console.log("ok   connect");

  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", clientInfo: { name: "sgy-mcp-probe", version: "1" }, capabilities: {} },
  });
  const init = await until(() => responses.get(1));
  if (!init) return fail("initialize", "no answer");
  if (init.error) return fail("initialize", JSON.stringify(init.error));
  console.log(clean(`ok   initialize (asked 2025-06-18, server answered ${init.result?.protocolVersion})`));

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
  console.log(clean(`ok   tools/list (${names.join(", ")})`));
  console.log(`PASS the shim reaches the bridge and lists ${REQUIRED_TOOLS.join(", ")}`);
}

try {
  await run();
} finally {
  if (process.exitCode === 1) {
    if (exitInfo) console.log(clean(`shim ${exitInfo}`));
    if (stderr.trim()) console.log(`shim stderr:\n${clean(stderr.trim())}`);
  }
  shim.stdin.end();
  if (shim.exitCode === null) shim.kill();
  await server.close();
}
