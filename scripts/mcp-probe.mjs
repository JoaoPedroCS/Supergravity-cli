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
//   npm run build && node scripts/mcp-probe.mjs        # the shim `sgy` gives agy (dist/)
//   node --import tsx scripts/mcp-probe.mjs --src      # the shim `npm run dev` gives agy
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STAGE_TIMEOUT_MS = 10_000;
const useSrc = process.argv.includes("--src");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modulePath = useSrc
  ? path.join(root, "src", "acp", "mcp-server.ts")
  : path.join(root, "dist", "acp", "mcp-server.js");

function fail(stage, detail) {
  console.log(`FAIL ${stage}: ${detail}`);
  process.exitCode = 1;
}

let mod;
try {
  mod = await import(pathToFileURL(modulePath).href);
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
console.log(`shim: ${entry.command} ${entry.args.join(" ")}`);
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
        console.log(`shim wrote a non-JSON line: ${line.slice(0, 200)}`);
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
  console.log(`ok   initialize (asked 2025-06-18, server answered ${init.result?.protocolVersion})`);

  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  const list = await until(() => responses.get(2));
  if (!list) return fail("tools/list", "no answer");
  if (list.error) return fail("tools/list", JSON.stringify(list.error));
  const names = (list.result?.tools ?? []).map((tool) => tool.name);
  if (!names.includes("delegate_task")) return fail("tools/list", `tools: ${names.join(", ") || "none"}`);
  console.log(`ok   tools/list (${names.join(", ")})`);
  console.log("PASS the shim reaches the bridge and lists delegate_task");
}

try {
  await run();
} finally {
  if (process.exitCode === 1) {
    if (exitInfo) console.log(`shim ${exitInfo}`);
    if (stderr.trim()) console.log(`shim stderr:\n${stderr.trim()}`);
  }
  shim.stdin.end();
  if (shim.exitCode === null) shim.kill();
  await server.close();
}
