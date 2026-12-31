#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);

const recordFile = process.env.FAKE_AGY_RECORD_FILE;
const record = (entry) => {
  if (recordFile) {
    fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
    // A PID from the suite's spawn log can belong to another process by teardown.
    if (entry.event === "spawn") {
      fs.watchFile(recordFile, { persistent: false, interval: 250 }, (stat) => {
        if (stat.nlink === 0) process.exit(0);
      });
    }
  }
};
const seenEnv = () => ({
  NODE_ENV: process.env.NODE_ENV ?? null,
  AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  BROWSER: process.env.BROWSER ?? null,
  SGY_TEST_SENTINEL: process.env.SGY_TEST_SENTINEL ?? null,
});

if (path.basename(process.argv[1]) === "git") {
  record({ event: "git", args, env: seenEnv() });
  process.exit(1);
}

function holdProbe(name) {
  if (process.env.FAKE_AGY_HOLD_PROBE !== name) return;
  process.on("SIGTERM", () => record({ event: "sigterm_ignored", probe: name }));
  record({ event: "spawn", probe: name, pid: process.pid });
  return new Promise(() => setInterval(() => {}, 1 << 30));
}

if (args[0] === "acp" && args.includes("--help")) {
  await holdProbe("help");
  record({ event: "help", env: seenEnv() });
  const helpText = process.env.FAKE_AGY_HELP ?? "agy 1.5.25\nUsage: agy acp\n";
  process.stdout.write(helpText);
  process.exit(Number(process.env.FAKE_AGY_HELP_EXIT ?? "0"));
}

if (args[0] === "usage" && args.includes("--json")) {
  await holdProbe("usage");
  record({ event: "usage", env: seenEnv() });
  const fixture = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../fixtures/agy-usage-sample.json",
  );
  process.stdout.write(process.env.FAKE_AGY_USAGE_JSON ?? fs.readFileSync(fixture, "utf8"));
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write(`Unknown command: ${args.join(" ")}\n`);
  process.exit(1);
}

record({
  event: "spawn",
  pid: process.pid,
  args,
  autoCompactOverride: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null,
  env: seenEnv(),
  cwd: process.cwd(),
});

if (process.env.FAKE_AGY_IGNORE_SIGTERM === "1") {
  process.on("SIGTERM", () => {
    record({ event: "sigterm_ignored" });
  });
  // A real hung agy stays alive after stdin closes; without this timer the
  // fake would exit on its own and SIGKILL escalation would never be needed.
  setInterval(() => {}, 1 << 30);
}

if (process.env.FAKE_AGY_STDERR_WARNING) {
  process.stderr.write(`${process.env.FAKE_AGY_STDERR_WARNING}\n`);
}

let sessionSeq = 0;
let buffer = "";
const heldPrompts = new Map();
const pendingPermissions = new Map();
let permissionSeq = 0;
process.stdin.setEncoding("utf8");

function configuredModes() {
  const raw = process.env.FAKE_AGY_MODES;
  if (!raw) {
    return [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ];
  }
  return raw
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => ({ value, name: value }));
}

const send = (obj) => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
};

function writeStderrAndThen(totalBytes, done) {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    done();
    return;
  }
  const chunk = Buffer.alloc(8192, "e");
  let remaining = totalBytes;
  const pump = () => {
    while (remaining > 0) {
      const size = Math.min(chunk.length, remaining);
      const slice = size === chunk.length ? chunk : chunk.subarray(0, size);
      remaining -= size;
      if (remaining === 0) {
        process.stderr.write(slice, done);
        return;
      }
      if (!process.stderr.write(slice)) {
        process.stderr.once("drain", pump);
        return;
      }
    }
    done();
  };
  pump();
}

const sendSplitUtf8 = (obj) => {
  const buf = Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`, "utf8");
  const emojiIdx = buf.indexOf(0xf0);
  const splitAt = emojiIdx !== -1 ? emojiIdx + 2 : Math.max(1, Math.floor(buf.length / 2));
  process.stdout.write(buf.subarray(0, splitAt));
  process.stdout.write(buf.subarray(splitAt));
};

process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (line.length > 0) {
      const msg = JSON.parse(line);
      if (!msg.method && msg.id != null) {
        record({ event: "client_response", id: msg.id, result: msg.result, error: msg.error });
        const pendingPerm = pendingPermissions.get(msg.id);
        if (pendingPerm) {
          pendingPermissions.delete(msg.id);
          pendingPerm(msg.result);
        }
        idx = buffer.indexOf("\n");
        continue;
      }
      record({ event: "rpc", method: msg.method, params: msg.params });
      if (msg.method === "initialize" && msg.id != null) {
        if (process.env.FAKE_AGY_AUTH_ERROR === "1") {
          send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
        } else {
          const configuredVersion = process.env.FAKE_AGY_INIT_VERSION;
          const agentInfo =
            configuredVersion === undefined
              ? { name: "agy", version: "1.5.25" }
              : configuredVersion === ""
                ? { name: "agy" }
                : { name: "agy", version: configuredVersion };
          send({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo,
              agentCapabilities: { loadSession: true },
            },
          });
        }
      } else if (msg.method === "session/new" && msg.id != null) {
        sessionSeq += 1;
        const prefix = process.env.FAKE_AGY_SESSION_PREFIX || "s";
        const newSid = `${prefix}-${sessionSeq}`;
        send({
          id: msg.id,
          result: {
            sessionId: newSid,
            configOptions: [
              {
                id: "model",
                category: "model",
                name: "Model",
                type: "select",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                ],
              },
              {
                id: "thought_level",
                category: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: "medium",
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                type: "select",
                currentValue: process.env.FAKE_AGY_INITIAL_MODE ?? configuredModes()[0]?.value ?? "default",
                options: configuredModes(),
              },
            ],
          },
        });
        if (process.env.FAKE_AGY_COMMANDS) {
          const cmds = process.env.FAKE_AGY_COMMANDS.split(",")
            .map((name) => name.trim())
            .filter(Boolean)
            .map((name) => ({ name, description: `Advertised ${name}` }));
          send({
            method: "session/update",
            params: {
              sessionId: newSid,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: cmds,
              },
            },
          });
        }
      } else if (msg.method === "session/load" && msg.id != null) {
        send({ id: msg.id, result: {} });
      } else if (msg.method === "session/set_model" && msg.id != null) {
        if (process.env.FAKE_AGY_REJECT_SETTING === "model") {
          send({ id: msg.id, error: { code: -32602, message: "Model rejected" } });
        } else if (msg.params?.configId === "mode") {
          const modes = configuredModes();
          const currentValue =
            process.env.FAKE_AGY_NOOP_MODE === "1"
              ? (process.env.FAKE_AGY_INITIAL_MODE ?? modes[0]?.value ?? "default")
              : String(msg.params?.value ?? "default");
          send({
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: "mode",
                  category: "mode",
                  name: "Mode",
                  type: "select",
                  currentValue,
                  options: modes,
                },
              ],
            },
          });
        } else {
          send({ id: msg.id, result: {} });
        }
      } else if (msg.method === "session/set_config_option" && msg.id != null) {
        if (
          process.env.FAKE_AGY_REJECT_SETTING &&
          (process.env.FAKE_AGY_REJECT_SETTING === msg.params?.configId ||
            process.env.FAKE_AGY_REJECT_SETTING === msg.params?.value)
        ) {
          send({ id: msg.id, error: { code: -32602, message: `Setting rejected: ${msg.params?.configId}` } });
        } else if (msg.params?.configId === "mode") {
          const modes = configuredModes();
          const currentValue =
            process.env.FAKE_AGY_NOOP_MODE === "1"
              ? (process.env.FAKE_AGY_INITIAL_MODE ?? modes[0]?.value ?? "default")
              : String(msg.params?.value ?? "default");
          send({
            id: msg.id,
            result: {
              configOptions: [
                {
                  id: "mode",
                  category: "mode",
                  name: "Mode",
                  type: "select",
                  currentValue,
                  options: modes,
                },
              ],
            },
          });
        } else {
          send({ id: msg.id, result: {} });
        }
      } else if (msg.method === "session/prompt" && msg.id != null) {
        const sid = msg.params?.sessionId;
        const postInitStderrBytes = Number(process.env.FAKE_AGY_POST_INIT_STDERR_BYTES ?? "0");
        const finish = (stopReason = "end_turn", extra = {}) =>
          writeStderrAndThen(postInitStderrBytes, () => send({ id: msg.id, result: { stopReason, ...extra } }));
        if (process.env.FAKE_AGY_REQUEST_PERMISSION) {
          const permMode = process.env.FAKE_AGY_REQUEST_PERMISSION;
          const permId = `perm-${++permissionSeq}`;
          const options =
            permMode === "persistent_only"
              ? [
                  { optionId: "opt-always-1", name: "Allow always", kind: "allow_always" },
                  { optionId: "opt-reject-1", name: "Reject", kind: "reject_once" },
                ]
              : [
                  { optionId: "opt-once-1", name: "Allow once", kind: "allow_once" },
                  { optionId: "opt-always-1", name: "Allow always", kind: "allow_always" },
                ];
          if (permMode === "hold") {
            heldPrompts.set(sid, { finish, onSigUsr2: () => {} });
          } else {
            pendingPermissions.set(permId, () => {
              finish(process.env.FAKE_AGY_STOP_REASON ?? "end_turn");
            });
          }
          send({
            id: permId,
            method: "session/request_permission",
            params: {
              sessionId: sid,
              toolCall: {
                toolCallId: `tc-perm-${permissionSeq}`,
                title: "Run shell command",
                name: "bash",
                rawInput: { command: "rm -rf /tmp/demo", token: "secret-perm-token-123456" },
              },
              options,
            },
          });
        } else if (process.env.FAKE_AGY_ASK_QUESTION === "1") {
          send({
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-ask-1",
                name: "ask_question",
                title: "Ask question",
                status: "pending",
                rawInput: {
                  questions: [{ question: "Continue unattended?", options: ["Yes", "No"] }],
                },
              },
            },
          });
          finish("end_turn");
        } else if (process.env.FAKE_AGY_HOLD_PROMPT) {
          const onSigUsr2 = () => {
            if (!heldPrompts.delete(sid)) return;
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "held response" },
                },
              },
            });
            finish();
            record({ event: "finished", pid: process.pid });
          };
          heldPrompts.set(sid, { finish, onSigUsr2 });
          process.once("SIGUSR2", onSigUsr2);
        } else {
          if (process.env.FAKE_AGY_TOOL_CALL === "1") {
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-fake-1",
                  name: "fetch",
                  title: "Fetch secret API",
                  kind: "fetch",
                  status: "in_progress",
                  rawInput: {
                    url: "https://example.test/api",
                    apiKey: "sk-fake-secret-value-1234567890",
                    authorization: "Bearer secret-bearer-token-9999999999",
                  },
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-fake-1",
                  status: "completed",
                },
              },
            });
          }
          if (process.env.FAKE_AGY_OVERSIZED_TOOL_CALL === "1") {
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-fake-huge",
                  name: "write_file",
                  title: "Write huge file",
                  kind: "edit",
                  status: "completed",
                  rawInput: {
                    Path: "huge.txt",
                    Content: "h".repeat(70_000),
                  },
                },
              },
            });
          }
          if (process.env.FAKE_AGY_SPLIT_UTF8 === "1") {
            sendSplitUtf8({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: process.env.FAKE_AGY_PROMPT_REPLY ?? "héllo 🚀 世界" },
                },
              },
            });
          } else if (process.env.FAKE_AGY_ECHO_PROMPT === "1") {
            const firstText = msg.params?.prompt?.[0]?.text ?? "";
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: firstText },
                },
              },
            });
          } else if (process.env.FAKE_AGY_PROMPT_REPLY) {
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: process.env.FAKE_AGY_PROMPT_REPLY },
                },
              },
            });
          }
          if (process.env.FAKE_AGY_USAGE === "1") {
            send({
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "usage_update", used: 1200, size: 200000 },
              },
            });
            finish(process.env.FAKE_AGY_STOP_REASON ?? "end_turn", {
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            });
          } else {
            finish(process.env.FAKE_AGY_STOP_REASON ?? "end_turn");
          }
        }
      } else if (msg.method === "session/cancel") {
        const sid = msg.params?.sessionId;
        const held = heldPrompts.get(sid);
        if (held) {
          heldPrompts.delete(sid);
          process.removeListener("SIGUSR2", held.onSigUsr2);
          held.finish("cancelled");
        }
      } else if (msg.method === "session/close" && msg.id != null) {
        send({ id: msg.id, result: {} });
      }
    }
    idx = buffer.indexOf("\n");
  }
});
