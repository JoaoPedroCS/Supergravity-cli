import { errorMessage, isRecord } from "../../src/util/guards.js";
import type { RelaySignal, TerminalAttrs } from "./pty-relay.js";
import type { PtyMark } from "./pty-session.js";
import type { TerminalModes, TerminalRegion } from "./xterm-terminal.js";

export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;
export const MIN_COLS = 20;
export const MAX_COLS = 400;
export const MIN_ROWS = 6;
export const MAX_ROWS = 200;

export const MIN_TIMEOUT_MS = 10;
export const MAX_TIMEOUT_MS = 60_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
export const MIN_STARTUP_TIMEOUT_MS = 100;

export const MIN_IDLE_TIMEOUT_MS = 50;
export const MAX_IDLE_TIMEOUT_MS = 60 * 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

export const DEFAULT_DEBUG_LOG_MAX_BYTES = 32 * 1024;
export const MAX_DEBUG_LOG_BYTES = 256 * 1024;
export const MAX_SEND_BYTES = 64 * 1024;
export const MAX_REGEX_LENGTH = 512;
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;

const FAKE_AGY_ENV_KEY_RE = /^FAKE_AGY_[A-Z0-9_]+$/;
const ALLOWED_EXTRA_ENV_KEYS = new Set(["NO_COLOR", "FORCE_COLOR", "COLORTERM", "TERM"]);
const FORBIDDEN_TARGET_KEYS = new Set(["command", "cmd", "executable", "execPath", "entry", "args", "bin", "shell"]);

export const ALLOWED_SIGNALS: ReadonlySet<RelaySignal> = new Set([
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
  "SIGCONT",
  "SIGKILL",
  "SIGUSR2",
]);

const NAMED_KEYS: Record<string, string> = {
  enter: "\r",
  return: "\r",
  esc: "\u001b",
  escape: "\u001b",
  tab: "\t",
  "shift+tab": "\u001b[Z",
  backtab: "\u001b[Z",
  backspace: "\u007f",
  delete: "\u001b[3~",
  space: " ",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  home: "\u001b[H",
  end: "\u001b[F",
  pageup: "\u001b[5~",
  pagedown: "\u001b[6~",
  "shift+enter": "\u001b[13;2u",
  "ctrl+enter": "\u001b[13;5u",
};

export type PilotErrorCode =
  | "INVALID_PARAMS"
  | "INVALID_TARGET"
  | "INVALID_ENV"
  | "INVALID_SIGNAL"
  | "UNKNOWN_SESSION"
  | "SESSION_CLOSED"
  | "STARTUP_FAILED"
  | "TIMEOUT"
  | "ASSERTION_FAILED"
  | "LOG_READ_FAILED"
  | "INTERNAL_ERROR";

export const PILOT_ERROR_CODES: ReadonlySet<PilotErrorCode> = new Set([
  "INVALID_PARAMS",
  "INVALID_TARGET",
  "INVALID_ENV",
  "INVALID_SIGNAL",
  "UNKNOWN_SESSION",
  "SESSION_CLOSED",
  "STARTUP_FAILED",
  "TIMEOUT",
  "ASSERTION_FAILED",
  "LOG_READ_FAILED",
  "INTERNAL_ERROR",
]);

const PARAM_ERROR_CODES = new Set<PilotErrorCode>([
  "INVALID_PARAMS",
  "INVALID_TARGET",
  "INVALID_ENV",
  "INVALID_SIGNAL",
]);

export class PilotError extends Error {
  readonly code: PilotErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: PilotErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PilotError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export type PilotCliTarget = "source" | "dist";

export interface PilotDriverOptions {
  repoRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
  defaultIdleTimeoutMs?: number;
  secrets?: readonly string[];
  onSessionExpired?: (sessionId: string) => void;
}

export interface PilotLaunchParams {
  target?: PilotCliTarget;
  cwd?: string;
  cols?: number;
  rows?: number;
  jobControl?: boolean;
  debug?: boolean;
  noMouse?: boolean;
  isolated?: boolean;
  term?: string;
  fakeAgyEnv?: Record<string, string>;
  skipSetupConfig?: boolean;
  withSetup?: boolean;
  idleTimeoutMs?: number;
  startupTimeoutMs?: number;
}

export interface PilotLaunchResult {
  sessionId: string;
  target: PilotCliTarget;
  cols: number;
  rows: number;
  cwd: string;
  stateDir: string;
  createdAt: number;
}

export interface PilotSendKeysParams {
  sessionId: string;
  text?: string;
  hex?: string;
  keys?: string[];
}

export interface PilotSendKeysResult {
  sessionId: string;
  mark: PtyMark;
  outputBytes: number;
  syncFrames: number;
}

export interface PilotResizeParams {
  sessionId: string;
  cols: number;
  rows: number;
}

export interface PilotResizeResult {
  sessionId: string;
  cols: number;
  rows: number;
  mark: PtyMark;
}

export interface PilotWaitForTextParams {
  sessionId: string;
  text?: string;
  regex?: string;
  timeoutMs?: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  region?: TerminalRegion;
}

export interface PilotWaitForIdleParams {
  sessionId: string;
  text?: string;
  regex?: string;
  timeoutMs?: number;
  quietMs?: number;
  stableMs?: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  allowNoCondition?: boolean;
  region?: TerminalRegion;
}

export interface PilotSnapshotParams {
  sessionId: string;
  region?: TerminalRegion;
}

export interface PilotSnapshotResult {
  sessionId: string;
  cols: number;
  rows: number;
  bufferType: "normal" | "alternate";
  cursor: {
    x: number;
    y: number;
    visible: boolean;
  };
  modes: TerminalModes;
  lines: string[];
  text: string;
  regionLines?: string[];
  attrs?: TerminalAttrs | null;
  syncFrames: number;
  bytesWritten: number;
  outputBytes: number;
}

export interface PilotReadDebugLogParams {
  sessionId: string;
  maxBytes?: number;
}

export interface PilotDebugLogResult {
  sessionId: string;
  files: string[];
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface PilotSignalParams {
  sessionId: string;
  signal: RelaySignal;
}

export interface PilotSignalResult {
  sessionId: string;
  signal: RelaySignal;
  ok: true;
}

export interface PilotAssertCleanExitParams {
  sessionId: string;
  expectedCode?: number;
  expectedSignal?: NodeJS.Signals | null;
  expectMouse?: boolean;
  expectAltScreen?: boolean;
  timeoutMs?: number;
  checkAttrs?: boolean;
}

export interface PilotCleanExitResult {
  sessionId: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  attrs: TerminalAttrs | null;
  snapshot: PilotSnapshotResult;
  sawAltScreen: boolean;
  sawMouse: boolean;
}

export interface PilotCloseSessionParams {
  sessionId: string;
}

export interface PilotCloseSessionResult {
  sessionId: string;
  closed: true;
}

export interface PilotSessionSummary {
  sessionId: string;
  target: PilotCliTarget;
  cols: number;
  rows: number;
  cwd: string;
  stateDir: string;
  createdAt: number;
  lastActivityAt: number;
}

export type PilotMethodName =
  | "launch"
  | "send_keys"
  | "resize"
  | "wait_for_text"
  | "wait_for_idle"
  | "snapshot"
  | "read_debug_log"
  | "signal"
  | "assert_clean_exit"
  | "close_session";

export type JsonRpcId = string | number | null;

export function extractJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" || value === null) return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

export function mapPilotErrorToRpc(error: unknown): { code: number; message: string; data: Record<string, unknown> } {
  if (error instanceof PilotError) {
    return {
      code: PARAM_ERROR_CODES.has(error.code) ? -32602 : -32000,
      message: error.message,
      data: { code: error.code, ...(error.details ?? {}) },
    };
  }
  return {
    code: -32000,
    message: errorMessage(error),
    data: { code: "INTERNAL_ERROR" },
  };
}

export function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new PilotError("INVALID_PARAMS", `${label} must be an object`);
  }
  return value;
}

export function rejectUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new PilotError("INVALID_PARAMS", `Unknown parameter "${key}" for ${label}`);
    }
  }
}

export function rejectForbiddenTargetKeys(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_TARGET_KEYS.has(key)) {
      throw new PilotError("INVALID_TARGET", `Parameter "${key}" is forbidden; launch only targets the project CLI`);
    }
  }
}

export function parseSessionId(obj: Record<string, unknown>): string {
  const value = obj.sessionId;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PilotError("INVALID_PARAMS", "sessionId must be a non-empty string");
  }
  return value;
}

export function parseIntInRange(
  value: unknown,
  label: string,
  min: number,
  max: number,
  fallback?: number,
): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new PilotError("INVALID_PARAMS", `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new PilotError("INVALID_PARAMS", `${label} must be a boolean`);
  }
  return value;
}

export function parseOptionalMark(value: unknown): PtyMark | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new PilotError("INVALID_PARAMS", "afterMark must be an object");
  }
  rejectUnknownKeys(value, new Set(["outputBytes", "syncFrames"]), "afterMark");
  const outputBytes = value.outputBytes;
  const syncFrames = value.syncFrames;
  if (typeof outputBytes !== "number" || !Number.isInteger(outputBytes) || outputBytes < 0) {
    throw new PilotError("INVALID_PARAMS", "afterMark.outputBytes must be a non-negative integer");
  }
  if (typeof syncFrames !== "number" || !Number.isInteger(syncFrames) || syncFrames < 0) {
    throw new PilotError("INVALID_PARAMS", "afterMark.syncFrames must be a non-negative integer");
  }
  return { outputBytes, syncFrames };
}

export function parseOptionalRegion(value: unknown): TerminalRegion | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new PilotError("INVALID_PARAMS", "region must be an object");
  }
  rejectUnknownKeys(value, new Set(["top", "left", "height", "width"]), "region");
  const top = parseIntInRange(value.top, "region.top", 0, MAX_ROWS);
  const left = parseIntInRange(value.left, "region.left", 0, MAX_COLS);
  const height = parseIntInRange(value.height, "region.height", 1, MAX_ROWS);
  const width = parseIntInRange(value.width, "region.width", 1, MAX_COLS);
  if (top === undefined || left === undefined || height === undefined || width === undefined) {
    throw new PilotError("INVALID_PARAMS", "region requires top, left, height, and width integers");
  }
  return { top, left, height, width };
}

export function parsePattern(text: unknown, regex: unknown, required: boolean): string | RegExp | undefined {
  if (text !== undefined && regex !== undefined) {
    throw new PilotError("INVALID_PARAMS", "Specify either text or regex, not both");
  }
  if (text !== undefined) {
    if (typeof text !== "string" || text.length === 0) {
      throw new PilotError("INVALID_PARAMS", "text must be a non-empty string");
    }
    return text;
  }
  if (regex !== undefined) {
    if (typeof regex !== "string" || regex.length === 0 || regex.length > MAX_REGEX_LENGTH) {
      throw new PilotError("INVALID_PARAMS", `regex must be a non-empty string up to ${MAX_REGEX_LENGTH} characters`);
    }
    try {
      return new RegExp(regex);
    } catch (error) {
      throw new PilotError("INVALID_PARAMS", `Invalid regex: ${errorMessage(error)}`);
    }
  }
  if (required) {
    throw new PilotError("INVALID_PARAMS", "Either text or regex is required");
  }
  return undefined;
}

export function parseFakeAgyEnv(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new PilotError("INVALID_ENV", "fakeAgyEnv must be an object mapping allowed env names to strings");
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const allowed =
      (FAKE_AGY_ENV_KEY_RE.test(key) && key !== "FAKE_AGY_RECORD_FILE") || ALLOWED_EXTRA_ENV_KEYS.has(key);
    if (!allowed) {
      throw new PilotError("INVALID_ENV", `Environment variable "${key}" is not allowed in pilot launch`);
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new PilotError("INVALID_ENV", `Environment variable "${key}" must be a string without NUL bytes`);
    }
    out[key] = value;
  }
  return out;
}

export function encodeKeyToken(token: string): string {
  const normalized = token.trim().toLowerCase();
  if (normalized in NAMED_KEYS) {
    return NAMED_KEYS[normalized]!;
  }
  const ctrlMatch = /^ctrl\+([a-z])$/.exec(normalized);
  if (ctrlMatch) {
    const code = ctrlMatch[1]!.charCodeAt(0) - 96;
    return String.fromCharCode(code);
  }
  const altMatch = /^alt\+([\x20-\x7e])$/.exec(normalized);
  if (altMatch) {
    return `\u001b${altMatch[1]!}`;
  }
  throw new PilotError("INVALID_PARAMS", `Unsupported key token: ${token}`);
}

export function buildKeyPayload(params: Record<string, unknown>): Buffer {
  const parts: Buffer[] = [];
  if (params.text !== undefined) {
    if (typeof params.text !== "string") {
      throw new PilotError("INVALID_PARAMS", "text must be a string");
    }
    if (params.text.length > 0) {
      parts.push(Buffer.from(params.text, "utf8"));
    }
  }
  if (params.keys !== undefined) {
    if (!Array.isArray(params.keys)) {
      throw new PilotError("INVALID_PARAMS", "keys must be an array of key names");
    }
    for (const token of params.keys) {
      if (typeof token !== "string" || token.trim().length === 0) {
        throw new PilotError("INVALID_PARAMS", "each key token must be a non-empty string");
      }
      parts.push(Buffer.from(encodeKeyToken(token), "utf8"));
    }
  }
  if (params.hex !== undefined) {
    if (typeof params.hex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(params.hex)) {
      throw new PilotError("INVALID_PARAMS", "hex must be a non-empty even-length hexadecimal string");
    }
    parts.push(Buffer.from(params.hex, "hex"));
  }
  const payload = Buffer.concat(parts);
  if (payload.byteLength === 0) {
    throw new PilotError("INVALID_PARAMS", "send_keys requires non-empty text, keys, or hex");
  }
  if (payload.byteLength > MAX_SEND_BYTES) {
    throw new PilotError("INVALID_PARAMS", `send_keys payload exceeds ${MAX_SEND_BYTES} bytes`);
  }
  return payload;
}

const LAUNCH_KEYS = new Set([
  "target",
  "cwd",
  "cols",
  "rows",
  "jobControl",
  "debug",
  "noMouse",
  "isolated",
  "term",
  "fakeAgyEnv",
  "skipSetupConfig",
  "withSetup",
  "idleTimeoutMs",
  "startupTimeoutMs",
]);
const SEND_KEYS_KEYS = new Set(["sessionId", "text", "hex", "keys"]);
const RESIZE_KEYS = new Set(["sessionId", "cols", "rows"]);
const WAIT_FOR_TEXT_KEYS = new Set(["sessionId", "text", "regex", "timeoutMs", "afterMark", "allowStale", "region"]);
const WAIT_FOR_IDLE_KEYS = new Set([
  "sessionId",
  "text",
  "regex",
  "timeoutMs",
  "quietMs",
  "stableMs",
  "afterMark",
  "allowStale",
  "allowNoCondition",
  "region",
]);
const SNAPSHOT_KEYS = new Set(["sessionId", "region"]);
const READ_DEBUG_LOG_KEYS = new Set(["sessionId", "maxBytes"]);
const SIGNAL_KEYS = new Set(["sessionId", "signal"]);
const ASSERT_CLEAN_EXIT_KEYS = new Set([
  "sessionId",
  "expectedCode",
  "expectedSignal",
  "expectMouse",
  "expectAltScreen",
  "timeoutMs",
  "checkAttrs",
]);
const CLOSE_SESSION_KEYS = new Set(["sessionId"]);

export interface ParsedLaunchParams {
  target: PilotCliTarget;
  cwd?: string;
  cols: number;
  rows: number;
  jobControl: boolean;
  debug: boolean;
  noMouse: boolean;
  isolated: boolean;
  term?: string;
  fakeAgyEnv: Record<string, string>;
  writeDefaultConfig: boolean;
  idleTimeoutMs: number;
  startupTimeoutMs: number;
}

export function parseLaunchParams(rawParams: unknown, defaultIdleTimeoutMs: number): ParsedLaunchParams {
  const obj = rawParams === undefined ? {} : assertObject(rawParams, "launch params");
  rejectForbiddenTargetKeys(obj);
  rejectUnknownKeys(obj, LAUNCH_KEYS, "launch");

  const targetRaw = obj.target ?? "source";
  if (targetRaw !== "source" && targetRaw !== "dist") {
    throw new PilotError("INVALID_TARGET", `Unsupported launch target "${String(targetRaw)}"; use "source" or "dist"`);
  }

  let cwd: string | undefined;
  if (obj.cwd !== undefined) {
    if (typeof obj.cwd !== "string" || obj.cwd.trim().length === 0) {
      throw new PilotError("INVALID_PARAMS", "cwd must be a non-empty string");
    }
    cwd = obj.cwd;
  }

  let term: string | undefined;
  if (obj.term !== undefined) {
    if (typeof obj.term !== "string" || obj.term.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(obj.term)) {
      throw new PilotError("INVALID_PARAMS", "term must be a printable non-empty string");
    }
    term = obj.term;
  }

  const skipSetupConfig = parseOptionalBoolean(obj.skipSetupConfig, "skipSetupConfig");
  const withSetup = parseOptionalBoolean(obj.withSetup, "withSetup") ?? false;

  return {
    target: targetRaw,
    ...(cwd !== undefined ? { cwd } : {}),
    cols: parseIntInRange(obj.cols, "cols", MIN_COLS, MAX_COLS, DEFAULT_COLS)!,
    rows: parseIntInRange(obj.rows, "rows", MIN_ROWS, MAX_ROWS, DEFAULT_ROWS)!,
    jobControl: parseOptionalBoolean(obj.jobControl, "jobControl") ?? false,
    debug: parseOptionalBoolean(obj.debug, "debug") ?? false,
    noMouse: parseOptionalBoolean(obj.noMouse, "noMouse") ?? false,
    isolated: parseOptionalBoolean(obj.isolated, "isolated") ?? false,
    ...(term !== undefined ? { term } : {}),
    fakeAgyEnv: parseFakeAgyEnv(obj.fakeAgyEnv),
    writeDefaultConfig: !withSetup && skipSetupConfig !== false,
    idleTimeoutMs: parseIntInRange(
      obj.idleTimeoutMs,
      "idleTimeoutMs",
      MIN_IDLE_TIMEOUT_MS,
      MAX_IDLE_TIMEOUT_MS,
      defaultIdleTimeoutMs,
    )!,
    startupTimeoutMs: parseIntInRange(
      obj.startupTimeoutMs,
      "startupTimeoutMs",
      MIN_STARTUP_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
      DEFAULT_STARTUP_TIMEOUT_MS,
    )!,
  };
}

export function parseSendKeysParams(rawParams: unknown): { sessionId: string; payload: Buffer } {
  const obj = assertObject(rawParams, "send_keys params");
  rejectUnknownKeys(obj, SEND_KEYS_KEYS, "send_keys");
  return { sessionId: parseSessionId(obj), payload: buildKeyPayload(obj) };
}

export function parseResizeParams(rawParams: unknown): { sessionId: string; cols: number; rows: number } {
  const obj = assertObject(rawParams, "resize params");
  rejectUnknownKeys(obj, RESIZE_KEYS, "resize");
  const sessionId = parseSessionId(obj);
  const cols = parseIntInRange(obj.cols, "cols", MIN_COLS, MAX_COLS);
  const rows = parseIntInRange(obj.rows, "rows", MIN_ROWS, MAX_ROWS);
  if (cols === undefined || rows === undefined) {
    throw new PilotError("INVALID_PARAMS", "resize requires integer cols and rows");
  }
  return { sessionId, cols, rows };
}

export function parseWaitForTextParams(rawParams: unknown): {
  sessionId: string;
  pattern: string | RegExp;
  timeoutMs: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  region?: TerminalRegion;
} {
  const obj = assertObject(rawParams, "wait_for_text params");
  rejectUnknownKeys(obj, WAIT_FOR_TEXT_KEYS, "wait_for_text");
  return {
    sessionId: parseSessionId(obj),
    pattern: parsePattern(obj.text, obj.regex, true)!,
    timeoutMs: parseIntInRange(obj.timeoutMs, "timeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_WAIT_TIMEOUT_MS)!,
    afterMark: parseOptionalMark(obj.afterMark),
    allowStale: parseOptionalBoolean(obj.allowStale, "allowStale"),
    region: parseOptionalRegion(obj.region),
  };
}

export function parseWaitForIdleParams(rawParams: unknown): {
  sessionId: string;
  pattern?: string | RegExp;
  allowNoCondition: boolean;
  timeoutMs: number;
  quietMs?: number;
  stableMs?: number;
  afterMark?: PtyMark;
  allowStale?: boolean;
  region?: TerminalRegion;
} {
  const obj = assertObject(rawParams, "wait_for_idle params");
  rejectUnknownKeys(obj, WAIT_FOR_IDLE_KEYS, "wait_for_idle");
  const pattern = parsePattern(obj.text, obj.regex, false);
  const allowNoCondition = parseOptionalBoolean(obj.allowNoCondition, "allowNoCondition") ?? false;
  if (pattern === undefined && !allowNoCondition) {
    throw new PilotError("INVALID_PARAMS", "wait_for_idle requires text or regex (or explicit allowNoCondition: true)");
  }
  return {
    sessionId: parseSessionId(obj),
    pattern,
    allowNoCondition,
    timeoutMs: parseIntInRange(obj.timeoutMs, "timeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_WAIT_TIMEOUT_MS)!,
    quietMs: parseIntInRange(obj.quietMs, "quietMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    stableMs: parseIntInRange(obj.stableMs, "stableMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    afterMark: parseOptionalMark(obj.afterMark),
    allowStale: parseOptionalBoolean(obj.allowStale, "allowStale"),
    region: parseOptionalRegion(obj.region),
  };
}

export function parseSnapshotParams(rawParams: unknown): { sessionId: string; region?: TerminalRegion } {
  const obj = assertObject(rawParams, "snapshot params");
  rejectUnknownKeys(obj, SNAPSHOT_KEYS, "snapshot");
  return { sessionId: parseSessionId(obj), region: parseOptionalRegion(obj.region) };
}

export function parseReadDebugLogParams(rawParams: unknown): { sessionId: string; maxBytes: number } {
  const obj = assertObject(rawParams, "read_debug_log params");
  rejectUnknownKeys(obj, READ_DEBUG_LOG_KEYS, "read_debug_log");
  const sessionId = parseSessionId(obj);
  let maxBytes = DEFAULT_DEBUG_LOG_MAX_BYTES;
  if (obj.maxBytes !== undefined) {
    if (typeof obj.maxBytes !== "number" || !Number.isInteger(obj.maxBytes) || obj.maxBytes < 1) {
      throw new PilotError("INVALID_PARAMS", "maxBytes must be a positive integer");
    }
    maxBytes = Math.min(obj.maxBytes, MAX_DEBUG_LOG_BYTES);
  }
  return { sessionId, maxBytes };
}

export function parseSignalParams(rawParams: unknown): { sessionId: string; signal: RelaySignal } {
  const obj = assertObject(rawParams, "signal params");
  rejectUnknownKeys(obj, SIGNAL_KEYS, "signal");
  const sessionId = parseSessionId(obj);
  const rawSignal = obj.signal;
  if (typeof rawSignal !== "string" || !ALLOWED_SIGNALS.has(rawSignal as RelaySignal)) {
    throw new PilotError(
      "INVALID_SIGNAL",
      `Unsupported signal "${String(rawSignal)}"; allowed: ${[...ALLOWED_SIGNALS].join(", ")}`,
    );
  }
  return { sessionId, signal: rawSignal as RelaySignal };
}

export function parseAssertCleanExitParams(rawParams: unknown): {
  sessionId: string;
  expectedCode?: number;
  expectedSignal?: NodeJS.Signals | null;
  expectMouse?: boolean;
  expectAltScreen?: boolean;
  checkAttrs: boolean;
  timeoutMs: number;
} {
  const obj = assertObject(rawParams, "assert_clean_exit params");
  rejectUnknownKeys(obj, ASSERT_CLEAN_EXIT_KEYS, "assert_clean_exit");
  let expectedSignal: NodeJS.Signals | null | undefined;
  if (obj.expectedSignal !== undefined) {
    if (obj.expectedSignal === null) {
      expectedSignal = null;
    } else if (typeof obj.expectedSignal === "string" && ALLOWED_SIGNALS.has(obj.expectedSignal as RelaySignal)) {
      expectedSignal = obj.expectedSignal as NodeJS.Signals;
    } else {
      throw new PilotError("INVALID_PARAMS", "expectedSignal must be null or an allowed signal name");
    }
  }
  return {
    sessionId: parseSessionId(obj),
    expectedCode: parseIntInRange(obj.expectedCode, "expectedCode", 0, 255),
    expectedSignal,
    expectMouse: parseOptionalBoolean(obj.expectMouse, "expectMouse"),
    expectAltScreen: parseOptionalBoolean(obj.expectAltScreen, "expectAltScreen"),
    checkAttrs: parseOptionalBoolean(obj.checkAttrs, "checkAttrs") ?? true,
    timeoutMs: parseIntInRange(obj.timeoutMs, "timeoutMs", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_WAIT_TIMEOUT_MS)!,
  };
}

export function parseCloseSessionParams(rawParams: unknown): { sessionId: string } {
  const obj = assertObject(rawParams, "close_session params");
  rejectUnknownKeys(obj, CLOSE_SESSION_KEYS, "close_session");
  return { sessionId: parseSessionId(obj) };
}
