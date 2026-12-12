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

/** The logger `createDebugLogger` returns: also names the files a run leaves behind. */
export interface DebugLogFile extends DebugLogger {
  /** The current part, then the older part if one survives; empty when logging is off. */
  survivingPaths(): string[];
}

export interface CreateDebugLoggerOptions {
  enabled: boolean;
  filePath?: string;
  /** Environment used to resolve `XDG_STATE_HOME` / `HOME` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Cap of one part in bytes; one older part is kept (tests). */
  maxPartBytes?: number;
  /** Debug runs kept by pruning, the current one included (tests). */
  keepRuns?: number;
  /** Clock for pruning's age check (tests). */
  now?: () => number;
  /** Whether a PID is alive: `undefined` when it can't be told (tests). */
  isPidAlive?: (pid: number) => boolean | undefined;
}

const DEFAULT_MAX_PART_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP_RUNS = 5;
/** A run with a part written this recently may belong to another running sgy. */
const RECENT_RUN_MS = 60 * 60 * 1000;
/** Room in a part for the rotation marker, so any record that fits the cap fits a fresh part. */
const MARKER_RESERVE_BYTES = 128;
/** `debug-<ISO stamp with : and . as ->-<pid>[.1].jsonl`, exactly as `defaultDebugLogPath` makes it. */
const DEBUG_LOG_NAME_RE = /^debug-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(\d+)(\.1)?\.jsonl$/;

/** The older part's path: `.jsonl` becomes `.1.jsonl`. */
export function olderPartPath(filePath: string): string {
  return filePath.endsWith(".jsonl") ? `${filePath.slice(0, -".jsonl".length)}.1.jsonl` : `${filePath}.1`;
}

function defaultIsPidAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EPERM: alive, owned by someone else.
    return code === "ESRCH" ? false : code === "EPERM" ? true : undefined;
  }
}

interface PruneOptions {
  keepRuns: number;
  now: number;
  /** The run being written now, never pruned. */
  currentPath: string;
  isPidAlive: (pid: number) => boolean | undefined;
}

/**
 * Keep the newest `keepRuns` debug runs in `dir` (the current one included) and delete the
 * files of older runs. A run is its parts grouped by stamp and PID. A run is kept anyway when
 * it is the current one, when any of its parts changed in the last hour, or when its PID is
 * alive or can't be checked. Only regular files whose names match the log pattern are touched.
 */
export function pruneDebugLogs(dir: string, options: PruneOptions): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const runs = new Map<string, { stamp: string; pid: number; files: string[]; recent: boolean }>();
  for (const name of names) {
    const match = DEBUG_LOG_NAME_RE.exec(name);
    if (!match) continue;
    const file = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const key = `${match[1]}-${match[2]}`;
    const run = runs.get(key) ?? { stamp: match[1]!, pid: Number(match[2]), files: [], recent: false };
    run.files.push(file);
    if (options.now - stat.mtimeMs < RECENT_RUN_MS) run.recent = true;
    runs.set(key, run);
  }
  const currentName = path.basename(options.currentPath);
  const ordered = [...runs.values()].sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : b.pid - a.pid));
  const deleted: string[] = [];
  const hasCurrent = ordered.some((run) =>
    run.files.some((file) => path.basename(file) === currentName),
  );
  let remaining = options.keepRuns - Number(hasCurrent);
  for (const run of ordered) {
    const current = run.files.some((file) => path.basename(file) === currentName);
    if (current) continue;
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }
    if (run.recent || options.isPidAlive(run.pid) !== false) continue;
    for (const file of run.files) {
      try {
        fs.unlinkSync(file);
        deleted.push(file);
      } catch {
        // Best effort: a file that can't be removed stays.
      }
    }
  }
  return deleted;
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
export function createDebugLogger(options: CreateDebugLoggerOptions): DebugLogFile {
  if (!options.enabled) {
    return {
      filePath: null,
      log: () => {},
      redact: () => {},
      close: () => {},
      survivingPaths: () => [],
    };
  }

  const targetPath = options.filePath ?? defaultDebugLogPath(options.env ?? process.env);
  const olderPath = olderPartPath(targetPath);
  const maxPartBytes = Math.max(options.maxPartBytes ?? DEFAULT_MAX_PART_BYTES, MARKER_RESERVE_BYTES * 2);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  let fd: number | null = openPart(targetPath);
  let currentIdentity = fs.fstatSync(fd);
  pruneDebugLogs(path.dirname(targetPath), {
    keepRuns: options.keepRuns ?? DEFAULT_KEEP_RUNS,
    now: (options.now ?? Date.now)(),
    currentPath: targetPath,
    isPidAlive: options.isPidAlive ?? defaultIsPidAlive,
  });
  let pending: string[] = [];
  const secrets = new Set<string>();
  let flushTimer: NodeJS.Immediate | null = null;
  let partBytes = 0;
  let part = 1;
  // The older part this logger created, so a later rotation replaces only its own file.
  let olderIdentity: fs.Stats | null = null;
  const owns = (file: string, identity: fs.Stats | null) => {
    const stat = lstatOrNull(file);
    return identity && stat?.isFile() && stat.dev === identity.dev && stat.ino === identity.ino;
  };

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

  const writeAll = (text: string): boolean => {
    if (fd === null) return false;
    if (text.length === 0) return true;
    const chunk = Buffer.from(text);
    try {
      for (let offset = 0; offset < chunk.length;) {
        const written = fs.writeSync(fd, chunk, offset, chunk.length - offset);
        if (written === 0) {
          closeFdSafe();
          return false;
        }
        offset += written;
      }
      return true;
    } catch {
      // Logging is best-effort, including at shutdown.
      closeFdSafe();
      return false;
    }
  };

  // Close before moving the part on Windows. Stop on any rotation failure.
  const rotate = (): boolean => {
    closeFdSafe();
    try {
      if (!owns(targetPath, currentIdentity)) return false;
      if (olderIdentity) {
        if (!owns(olderPath, olderIdentity)) return false;
        fs.unlinkSync(olderPath);
      }
      // Linking fails atomically if another file already occupies the destination.
      fs.linkSync(targetPath, olderPath);
      olderIdentity = currentIdentity;
      fs.unlinkSync(targetPath);
      fd = openPart(targetPath);
      currentIdentity = fs.fstatSync(fd);
    } catch {
      closeFdSafe();
      return false;
    }
    part += 1;
    partBytes = 0;
    return true;
  };

  const flush = (): void => {
    flushTimer = null;
    if (fd === null || pending.length === 0) return;
    const lines = pending;
    pending = [];
    let batch = "";
    for (const line of lines) {
      const bytes = Buffer.byteLength(line);
      if (partBytes > 0 && partBytes + bytes > maxPartBytes) {
        if (!writeAll(batch) || !rotate()) return;
        batch = `${JSON.stringify({ ts: new Date().toISOString(), event: "debug_log_rotated", part })}\n`;
        partBytes = Buffer.byteLength(batch);
      }
      batch += line;
      partBytes += bytes;
    }
    writeAll(batch);
  };

  return {
    filePath: targetPath,
    log(direction: DebugDirection, payload: unknown): void {
      if (fd === null) {
        return;
      }
      const ts = new Date().toISOString();
      const entry = { ts, direction, payload };
      let line = `${serializeEntry(entry, secrets)}\n`;
      const bytes = Buffer.byteLength(line);
      // A record that can't fit a part with its marker is replaced by its size.
      if (bytes > maxPartBytes - MARKER_RESERVE_BYTES) {
        line = `${JSON.stringify({ ts, direction, event: "debug_record_omitted", bytes })}\n`;
      }
      pending.push(line);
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
    survivingPaths(): string[] {
      const paths: string[] = [];
      if (owns(targetPath, currentIdentity)) paths.push(targetPath);
      if (owns(olderPath, olderIdentity)) paths.push(olderPath);
      return paths;
    },
  };
}

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** Create a part with mode 0600 and `O_EXCL`, so an existing file or symlink is never reused. */
function openPart(file: string): number {
  if (process.platform === "win32" && lstatOrNull(file)) {
    const err = new Error(`EEXIST: file already exists, open '${file}'`) as NodeJS.ErrnoException;
    err.code = "EEXIST";
    throw err;
  }
  const { O_WRONLY, O_CREAT, O_EXCL, O_APPEND } = fs.constants;
  return fs.openSync(file, O_WRONLY | O_CREAT | O_EXCL | O_APPEND, 0o600);
}
