import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../store/state-dir.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { isRecord } from "../util/guards.js";

/** `in`/`out`: ACP frames; `mcp`: orchestrator bridge events; `app`: internal errors. */
export type DebugDirection = "in" | "out" | "mcp" | "app";

export interface DebugLogger {
  readonly filePath: string | null;
  log(direction: DebugDirection, payload: unknown): void;
  /** Register a secret: every later line has each occurrence replaced by `[redacted]`. */
  redact(secret: string): void;
  close(): void;
}

export interface CreateDebugLoggerOptions {
  enabled: boolean;
  filePath?: string;
  /** Environment used to resolve `XDG_STATE_HOME` / `HOME` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Determine whether JSON-RPC debug logging is enabled via CLI flags or env.
 */
export function isDebugEnabled(argv: string[], env: NodeJS.ProcessEnv): boolean {
  return (
    argv.includes("--debug") ||
    env.SUPERGRAVITY_DEBUG === "1" ||
    env.ANTI_FRICTION_DEBUG === "1"
  );
}

/**
 * Per-user state directory for debug logs: `$XDG_STATE_HOME/supergravity`, falling
 * back to `~/.local/state/supergravity`.
 */
export function debugLogDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return resolveStateDir(env);
}

function defaultDebugLogPath(env: NodeJS.ProcessEnv): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(debugLogDirectory(env), `debug-${stamp}-${process.pid}.jsonl`);
}

/** JSON replacer that swaps inline base64 image data for a length marker. */
function imageDataReplacer(_key: string, value: unknown): unknown {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "image" &&
    typeof (value as { data?: unknown }).data === "string"
  ) {
    return {
      ...(value as Record<string, unknown>),
      data: `[${(value as { data: string }).data.length} chars base64 omitted]`,
    };
  }
  return value;
}

function shouldRedactImages(direction: DebugDirection, payload: unknown): boolean {
  return direction === "out" && isRecord(payload) && payload.method === "session/prompt";
}

/** The env entry that carries the orchestrator bridge's secret in `mcpServers`. */
const BRIDGE_TOKEN_ENV = "SUPERGRAVITY_MCP_TOKEN";
const REDACTED = "[redacted]";

/** JSON replacer that blanks the bridge token in any `{ name, value }` env entry. */
function bridgeTokenReplacer(_key: string, value: unknown): unknown {
  if (isRecord(value) && value.name === BRIDGE_TOKEN_ENV && typeof value.value === "string") {
    return { ...value, value: REDACTED };
  }
  return value;
}

/** Redact echoed bridge tokens in JSON values and keys before they reach a consumer.
 * Keep the original object (and any terminal formatting) unless a token actually occurs.
 */
export function scrubBridgePayload<T>(payload: T, secrets: ReadonlySet<string>): T {
  if (!secrets.size) return payload;
  function scrubText(text: string): string {
    for (const secret of secrets) {
      if (text.length < secret.length) continue;
      if (text.includes(secret)) text = text.replaceAll(secret, REDACTED);
      // A UI that strips controls could otherwise reassemble a colorized token.
      if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) {
        const plain = stripTerminalControls(text, { keepLayout: true });
        if (plain.includes(secret)) text = plain.replaceAll(secret, REDACTED);
      }
    }
    return text;
  }
  function visit(value: unknown): unknown {
    if (typeof value === "string") return scrubText(value);
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const item = visit(value[i]);
        if (item !== value[i]) (copy ??= value.slice())[i] = item;
      }
      return copy ?? value;
    }
    if (!isRecord(value)) return value;
    let copy: Record<string, unknown> | undefined;
    for (const key of Object.keys(value)) {
      const name = scrubText(key);
      const item = visit(value[key]);
      if (key === name && item === value[key]) continue;
      copy ??= { ...value };
      if (key !== name) delete copy[key];
      copy[name] = item;
    }
    return copy ?? value;
  }
  return visit(payload) as T;
}

function serializeEntry(
  entry: { direction: DebugDirection; payload: unknown },
  secrets: ReadonlySet<string>,
): string {
  let line = shouldRedactImages(entry.direction, entry.payload)
    ? JSON.stringify(entry, imageDataReplacer)
    : JSON.stringify(entry);
  // Session requests that attach the orchestrator carry the token in `mcpServers[].env`,
  // even a token this logger was never told about.
  if (line.includes(`"${BRIDGE_TOKEN_ENV}"`)) {
    line = JSON.stringify(JSON.parse(line) as unknown, bridgeTokenReplacer);
  }
  // Anything else (a stringified error, MCP metadata) loses the actual secret value.
  for (const secret of secrets) line = line.replaceAll(secret, REDACTED);
  return line;
}

/**
 * Create an opt-in JSONL debug logger. The file is created atomically with mode
 * 0600 and `O_EXCL`, so an existing file or symlink at the path is never reused.
 */
export function createDebugLogger(options: CreateDebugLoggerOptions): DebugLogger {
  if (!options.enabled) {
    return {
      filePath: null,
      log: () => {},
      redact: () => {},
      close: () => {},
    };
  }

  const targetPath = options.filePath ?? defaultDebugLogPath(options.env ?? process.env);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    try {
      fs.lstatSync(targetPath);
      const err = new Error(`EEXIST: file already exists, open '${targetPath}'`) as NodeJS.ErrnoException;
      err.code = "EEXIST";
      throw err;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  let fd: number | null = fs.openSync(targetPath, O_WRONLY | O_CREAT | O_EXCL | O_APPEND, 0o600);
  let pending: string[] = [];
  const secrets = new Set<string>();
  let flushTimer: NodeJS.Immediate | null = null;

  const closeFdSafe = (): void => {
    if (fd === null) {
      return;
    }
    const targetFd = fd;
    fd = null;
    try {
      fs.closeSync(targetFd);
    } catch {
      // Ignore close errors during teardown.
    }
  };

  const flush = (): void => {
    flushTimer = null;
    if (fd === null || pending.length === 0) return;
    const chunk = Buffer.from(pending.join(""));
    pending = [];
    try {
      for (let offset = 0; offset < chunk.length;) {
        const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
        if (written === 0) {
          closeFdSafe();
          return;
        }
        offset += written;
      }
    } catch {
      // Logging is best-effort, including at shutdown.
      closeFdSafe();
    }
  };

  return {
    filePath: targetPath,
    log(direction: DebugDirection, payload: unknown): void {
      if (fd === null) {
        return;
      }
      const entry = {
        ts: new Date().toISOString(),
        direction,
        payload,
      };
      const line = serializeEntry(entry, secrets);
      pending.push(`${line}\n`);
      if (flushTimer === null) {
        // Batch writes outside ACP dispatch while keeping exit cleanup synchronous.
        flushTimer = setImmediate(flush);
        flushTimer.unref?.();
      }
    },
    redact(secret: string): void {
      // A short secret would scrub ordinary text (and could split JSON escapes); tokens are 64 hex.
      if (secret.length >= 16) secrets.add(secret);
    },
    close(): void {
      if (flushTimer !== null) {
        clearImmediate(flushTimer);
      }
      flush();
      closeFdSafe();
    },
  };
}
