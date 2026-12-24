#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const STAGE_TIMEOUT_MS = 10_000;
const REQUIRED_TOOLS = ["delegate_task", "task_status", "task_cancel"];

function parseArgs(argv) {
  let useSrc = false;
  let emitReceipt = false;
  let rootArg = null;
  let workingTreeHash = null;
  let gitHead = null;
  let milestone = null;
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
    } else if (arg === "--working-tree-hash" || arg.startsWith("--working-tree-hash=")) {
      workingTreeHash = arg === "--working-tree-hash" ? argv[++i] : arg.slice("--working-tree-hash=".length);
    } else if (arg === "--git-head" || arg.startsWith("--git-head=")) {
      gitHead = arg === "--git-head" ? argv[++i] : arg.slice("--git-head=".length);
    } else if (arg === "--milestone" || arg.startsWith("--milestone=")) {
      milestone = arg === "--milestone" ? argv[++i] : arg.slice("--milestone=".length);
    } else {
      console.log(`FAIL args: unknown option ${arg}`);
      process.exit(2);
    }
  }
  return { useSrc, emitReceipt, rootArg, workingTreeHash, gitHead, milestone };
}

const { useSrc, emitReceipt, rootArg, workingTreeHash, gitHead, milestone } = parseArgs(process.argv.slice(2));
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

function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return "null";
}

if (process.env.NODE_DEBUG) {
  // Node reads NODE_DEBUG at startup, so it cannot be turned off from here.
  console.log("FAIL env: unset NODE_DEBUG first (its tracing would print the bridge token)");
  process.exit(2);
}

let token = null;
let strip = (text) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
function redactPaths(text) {
  let out = text;
  const replacements = [
    [root, "<repo>"],
    [os.homedir(), "<home>"],
    [os.tmpdir(), "<tmp>"],
  ];
  for (const [raw, placeholder] of replacements) {
    if (!raw || raw.length <= 1) continue;
    out = out.replaceAll(raw, placeholder).replaceAll(raw.replaceAll("\\", "/"), placeholder);
  }
  return out
    .replace(/[A-Za-z]:\\Users\\[^\\/\s"'`]+/g, "<home>")
    .replace(/[A-Za-z]:\/Users\/[^\\/\s"'`]+/g, "<home>")
    .replace(/\/Users\/[^/\s"'`]+/g, "<home>")
    .replace(/\/home\/[^/\s"'`]+/g, "<home>")
    .replace(/(?:\/private)?\/var\/folders\/[^/\s"'`]+(?:\/[^/\s"'`]+)*/g, "<tmp>");
}
function clean(value) {
  // Removing a control sequence can join two parts of the token. Redact the final text.
  let text = strip(String(value));
  if (token) text = text.replaceAll(token, "[redacted]");
  return emitReceipt ? redactPaths(text) : text;
}

function writeReceiptOutput() {
  if (!emitReceipt) return;
  let pkgVersion = "0.0.0";
  try {
    pkgVersion = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version ?? pkgVersion;
  } catch {}
  let resolvedHead = gitHead;
  if (!resolvedHead) {
    const headRes = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", windowsHide: true });
    if (headRes.status === 0) resolvedHead = headRes.stdout.trim();
  }
  const code = process.exitCode ?? 0;
  const result = { lines: receiptLines, reusedFromOfflineVerify: false };
  const receipt = {
    schemaVersion: 1,
    milestone: milestone || pkgVersion,
    scenarioId: "mcp-probe",
    command: useSrc ? "node --import tsx scripts/mcp-probe.mjs --src" : "npm run probe:mcp",
    platform: `${process.platform}-${process.arch}`,
    versions: { sgy: pkgVersion, node: process.versions.node },
    gitHead: resolvedHead && /^[0-9a-f]{40}$/i.test(resolvedHead) ? resolvedHead.toLowerCase() : "0".repeat(40),
    workingTreeHash:
      workingTreeHash && /^[0-9a-f]{64}$/i.test(workingTreeHash) ? workingTreeHash.toLowerCase() : "0".repeat(64),
    status: code === 0 ? "pass" : "fail",
    exitCode: code,
    outputSha256: crypto.createHash("sha256").update(Buffer.from(canonicalJson(result), "utf8")).digest("hex"),
    result,
  };
  console.log(JSON.stringify(receipt));
}

function fail(stage, detail) {
  logLine(`FAIL ${stage}: ${clean(detail)}`);
  process.exitCode = 1;
}

let mod;
try {
  mod = await import(pathToFileURL(modulePath).href);
  const terminalText = await import(pathToFileURL(path.join(sourceRoot, "util", `terminal-text.${ext}`)).href);
  strip = (text) => terminalText.stripTerminalControls(text, { keepLayout: true });
} catch (error) {
  fail("load", `${modulePath}: ${error instanceof Error ? error.message : String(error)}${useSrc ? "" : " (run `npm run build` first)"}`);
  writeReceiptOutput();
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
logLine(clean(`shim: ${entry.command} ${entry.args.join(" ")}`));
logLine(`env:  ${entry.env.map((item) => item.name).join(", ")} (values not shown)`);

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
  writeReceiptOutput();
}
