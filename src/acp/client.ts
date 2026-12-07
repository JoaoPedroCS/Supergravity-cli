import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type ContentBlock,
  type ClientConnection,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import type { DebugLogger } from "./debug-log.js";
import { IMAGES_UNSUPPORTED_MESSAGE } from "../input/clipboard.js";
import { parseAutoCompactOverride } from "../store/auto-compact.js";
import { normalizeStopReason, type SessionStore } from "../store/session-store.js";
import { extractModelThoughtLevels } from "../ui/effort-catalog.js";
import type {
  AvailableMode,
  AvailableModel,
  AvailableThoughtLevel,
  PermissionContent,
  PermissionOption,
  PromptAttachments,
  SessionState,
  SessionStatus,
  TurnUsage,
} from "../types/acp.js";

export interface AcpClientOptions {
  store: SessionStore;
  debugLogger: DebugLogger;
  isolated?: boolean;
  spawnFn?: typeof spawn;
  /** How long `stop()` waits after SIGTERM before sending SIGKILL (default 2000ms). */
  killGraceMs?: number;
  /** Optional `AGY_CLI_AUTO_COMPACT_OVERRIDE` forwarded to `agy acp` env when valid. */
  autoCompactOverride?: string;
}

export interface ListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

export type AgyAvailabilityResult =
  | { ok: true; version?: string }
  | { ok: false; error: string };

interface SessionSetupModels {
  currentModelId?: string;
  availableModels?: Array<{
    modelId: string;
    name: string;
    description?: string | null;
  }>;
}

type RawNewSessionResponse = NewSessionResponse & {
  models?: SessionSetupModels | null;
};

type RawLoadSessionResponse = LoadSessionResponse & {
  models?: SessionSetupModels | null;
};

type RawSessionSetupResponse = RawNewSessionResponse | RawLoadSessionResponse;

interface SessionMetadata {
  modelId: string;
  availableModels: AvailableModel[];
  modeId: string;
  availableModes: AvailableMode[];
  thoughtLevel: string;
  availableThoughtLevels: AvailableThoughtLevel[];
  modelThoughtLevels?: Record<string, string[]>;
}

interface PendingPermissionEntry {
  resolve: (response: RequestPermissionResponse) => void;
  cleanup?: () => void;
}

interface ActiveTurnEntry {
  closed: boolean;
  finishOnClose: () => void;
}

const MAX_STDERR_CHARS = 4096;
const MAX_CONSECUTIVE_CRASHES = 3;
const CRASH_WINDOW_MS = 5000;
const MINIMUM_AGY_VERSION = "1.5.0";
const SESSION_UPDATE_INTERNAL_METHOD = "_supergravity/session_update";
const DEFAULT_KILL_GRACE_MS = 2000;
/** Upper bound on flushing `session/cancel` notifications during shutdown. */
const SHUTDOWN_CANCEL_TIMEOUT_MS = 500;
export { IMAGES_UNSUPPORTED_MESSAGE };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Send SIGTERM, then SIGKILL if the process is still alive after `graceMs`.
 * Resolves once the process has exited (or right after SIGKILL).
 */
async function terminateChild(child: ChildProcess, graceMs: number): Promise<void> {
  if (hasExited(child)) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const result = await Promise.race([
    exited.then(() => "exited" as const),
    delay(graceMs).then(() => "timeout" as const),
  ]);
  if (result === "timeout" && !hasExited(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

const IN_FLIGHT_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  "thinking",
  "working",
  "waiting_approval",
]);

const REPLAY_CONTENT_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "tool_call",
  "tool_call_update",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendTail(current: string, chunk: unknown): string {
  const next = `${current}${String(chunk)}`;
  if (next.length <= MAX_STDERR_CHARS) {
    return next;
  }
  return next.slice(next.length - MAX_STDERR_CHARS);
}

function parseSemver(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return 0;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) {
      return pa[i]! - pb[i]!;
    }
  }
  return 0;
}

function extractVersion(text: string): string | undefined {
  const match = /(?:^|[\sv])(\d+\.\d+\.\d+)\b/.exec(text);
  return match?.[1];
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof RequestError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  if (isRecord(error) && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

function isRequestCancelledError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32800) {
    return true;
  }
  return isRecord(error) && error.code === -32800;
}

function isAuthError(error: unknown, stderrText = ""): boolean {
  if (error instanceof RequestError && error.code === -32000) {
    return true;
  }
  if (isRecord(error) && error.code === -32000) {
    return true;
  }
  const combined = `${formatErrorMessage(error)}\n${stderrText}`;
  return /auth(?:entication)?\s*(?:required|failed|error)|unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|agy\s+acp\s+--login|sign\s*in/i.test(
    combined,
  );
}

function formatStartupError(error: unknown, stderrText = ""): Error {
  const detail = formatErrorMessage(error);
  if (isAuthError(error, stderrText)) {
    return new Error(
      `Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again. (${detail})`,
    );
  }
  const trimmedStderr = stderrText.trim();
  if (trimmedStderr.length > 0 && !detail.includes(trimmedStderr)) {
    return new Error(`Failed to start 'agy acp': ${detail} (${trimmedStderr})`);
  }
  return error instanceof Error ? error : new Error(detail);
}

interface FlatOption {
  value: string;
  name: string;
  description: string | null;
}

function flattenSelectOptions(raw: unknown): FlatOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: FlatOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item.options)) {
      result.push(...flattenSelectOptions(item.options));
      continue;
    }
    if (typeof item.value === "string" && typeof item.name === "string") {
      result.push({
        value: item.value,
        name: item.name,
        description: typeof item.description === "string" ? item.description : null,
      });
    }
  }
  return result;
}

function resolveConfigCategory(opt: SessionConfigOption): "mode" | "model" | "thought_level" | null {
  const category = typeof opt.category === "string" ? opt.category : "";
  if (category === "mode" || opt.id === "mode") {
    return "mode";
  }
  if (category === "model" || opt.id === "model") {
    return "model";
  }
  if (
    category === "thought_level" ||
    opt.id === "thought_level" ||
    opt.id === "thoughtLevel"
  ) {
    return "thought_level";
  }
  return null;
}

function extractSessionMetadata(
  response: RawSessionSetupResponse,
  base?: Partial<SessionMetadata>,
): SessionMetadata {
  const metadata: SessionMetadata = {
    modelId: base?.modelId ?? "",
    availableModels: base?.availableModels ?? [],
    modeId: base?.modeId ?? "",
    availableModes: base?.availableModes ?? [],
    thoughtLevel: base?.thoughtLevel ?? "",
    availableThoughtLevels: base?.availableThoughtLevels ?? [],
    ...(base?.modelThoughtLevels ? { modelThoughtLevels: base.modelThoughtLevels } : {}),
  };

  if (response.modes) {
    if (typeof response.modes.currentModeId === "string") {
      metadata.modeId = response.modes.currentModeId;
    }
    if (Array.isArray(response.modes.availableModes)) {
      metadata.availableModes = response.modes.availableModes.map((mode) => ({
        id: mode.id,
        name: mode.name,
        description: mode.description ?? null,
      }));
    }
  }

  let rawAvailableModels: Array<{ modelId: string }> | null = null;
  if (response.models) {
    if (typeof response.models.currentModelId === "string") {
      metadata.modelId = response.models.currentModelId;
    }
    if (Array.isArray(response.models.availableModels)) {
      rawAvailableModels = response.models.availableModels;
      metadata.availableModels = response.models.availableModels.map((model) => ({
        modelId: model.modelId,
        name: model.name,
        description: model.description ?? null,
      }));
    }
  }

  let baseModelIds: string[] = [];
  let hasModelOption = false;
  let hasThoughtOption = false;

  if (Array.isArray(response.configOptions)) {
    for (const opt of response.configOptions) {
      if (opt.type !== "select" || typeof opt.currentValue !== "string") {
        continue;
      }
      const key = resolveConfigCategory(opt);
      const options = flattenSelectOptions(opt.options);
      if (key === "mode") {
        metadata.modeId = opt.currentValue;
        if (options.length > 0) {
          metadata.availableModes = options.map((o) => ({
            id: o.value,
            name: o.name,
            description: o.description,
          }));
        }
      } else if (key === "model") {
        hasModelOption = true;
        metadata.modelId = opt.currentValue;
        if (options.length > 0) {
          baseModelIds = options.map((o) => o.value);
          metadata.availableModels = options.map((o) => ({
            modelId: o.value,
            name: o.name,
            description: o.description,
          }));
        }
      } else if (key === "thought_level") {
        hasThoughtOption = true;
        metadata.thoughtLevel = opt.currentValue;
        if (options.length > 0) {
          metadata.availableThoughtLevels = options.map((o) => ({
            value: o.value,
            name: o.name,
            description: o.description,
          }));
        }
      }
    }
    if (hasModelOption && !hasThoughtOption) {
      metadata.thoughtLevel = "";
      metadata.availableThoughtLevels = [];
    }
  }

  if (rawAvailableModels && baseModelIds.length > 0) {
    metadata.modelThoughtLevels = extractModelThoughtLevels(rawAvailableModels, baseModelIds);
  }

  return metadata;
}

function normalizeUsage(raw: unknown): TurnUsage | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    return null;
  }
  return {
    ...(typeof raw.inputTokens === "number" ? { inputTokens: raw.inputTokens } : {}),
    ...(typeof raw.outputTokens === "number" ? { outputTokens: raw.outputTokens } : {}),
    ...(typeof raw.cachedReadTokens === "number"
      ? { cachedReadTokens: raw.cachedReadTokens }
      : {}),
    ...(typeof raw.cachedWriteTokens === "number"
      ? { cachedWriteTokens: raw.cachedWriteTokens }
      : {}),
    ...(typeof raw.thoughtTokens === "number" ? { thoughtTokens: raw.thoughtTokens } : {}),
    ...(typeof raw.totalTokens === "number" ? { totalTokens: raw.totalTokens } : {}),
  };
}

function createLoggedStream(base: Stream, debugLogger: DebugLogger): Stream {
  const safeLog = (direction: "in" | "out", payload: AnyMessage) => {
    try {
      debugLogger.log(direction, payload);
    } catch {
      // Never allow debug logging failures to interrupt ACP traffic.
    }
  };

  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        safeLog("in", message);
        // Rewrite incoming session/update to an internal method so ClientApp's
        // built-in SessionUpdateRouter does not reject or drop valid-for-store
        // payloads (e.g. missing tool_call.title or modeId) via strict Zod parsing
        // while preserving Connection's per-task FIFO dispatch ordering.
        if (
          isRecord(message) &&
          !("id" in message) &&
          message.method === methods.client.session.update
        ) {
          controller.enqueue({
            ...message,
            method: SESSION_UPDATE_INTERNAL_METHOD,
          } as AnyMessage);
          return;
        }
        controller.enqueue(message);
      },
    }),
  );

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      safeLog("out", message);
      const writer = base.writable.getWriter();
      try {
        await writer.write(message);
      } finally {
        writer.releaseLock();
      }
    },
    async close() {
      await base.writable.close();
    },
    async abort(reason) {
      await base.writable.abort(reason);
    },
  });

  return { readable, writable };
}

/**
 * Normalize ACP `toolCall.content` into text blocks and diffs for the permission modal.
 */
export function normalizePermissionContent(raw: unknown): PermissionContent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: PermissionContent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
      result.push({
        kind: "diff",
        path: item.path,
        oldText: typeof item.oldText === "string" ? item.oldText : null,
        newText: item.newText,
      });
    } else if (
      item.type === "content" &&
      isRecord(item.content) &&
      item.content.type === "text" &&
      typeof item.content.text === "string"
    ) {
      result.push({ kind: "text", text: item.content.text });
    }
  }
  return result;
}

/**
 * Verify that `agy` is installed and supports `agy acp` (Antigravity CLI v1.5.0+).
 */
export function checkAgyAvailability(
  spawnFn: typeof spawn = spawn,
): Promise<AgyAvailabilityResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn("agy", ["acp", "--help"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        ok: false,
        error: `Unable to launch Antigravity CLI ('agy'): ${formatErrorMessage(error)}. Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ so 'agy acp' is available.`,
      });
      return;
    }

    let stdoutText = "";
    let stderrText = "";
    let settled = false;
    let exitFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: AgyAvailabilityResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (exitFallbackTimer !== null) {
        clearTimeout(exitFallbackTimer);
        exitFallbackTimer = null;
      }
      resolve(result);
    };

    child.stdout?.on("data", (chunk) => {
      stdoutText = appendTail(stdoutText, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrText = appendTail(stderrText, chunk);
    });

    const finalizeExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code !== 0) {
        const reason =
          stderrText.trim() ||
          (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
        finish({
          ok: false,
          error: `'agy acp --help' failed (${reason}). Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
        });
        return;
      }

      const version = extractVersion(`${stdoutText}\n${stderrText}`);
      if (version && compareSemver(version, MINIMUM_AGY_VERSION) < 0) {
        finish({
          ok: false,
          error: `Detected 'agy' v${version}, but Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
        });
        return;
      }

      finish(version ? { ok: true, version } : { ok: true });
    };

    child.once("error", (error) => {
      finish({
        ok: false,
        error: `Antigravity CLI ('agy') could not be executed (${formatErrorMessage(error)}). Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ and ensure 'agy' is on your PATH.`,
      });
    });

    child.once("close", (code, signal) => {
      finalizeExit(code, signal);
    });

    child.once("exit", (code, signal) => {
      if (
        (!child.stdout || child.stdout.readableEnded) &&
        (!child.stderr || child.stderr.readableEnded)
      ) {
        finalizeExit(code, signal);
        return;
      }
      // Allow a brief window for stdio streams / 'close' while ensuring minimal mocks never hang.
      exitFallbackTimer = setTimeout(() => {
        finalizeExit(code, signal);
      }, 25);
      exitFallbackTimer.unref?.();
    });
  });
}

/**
 * ACP client managing the `agy acp` child process, JSON-RPC multiplexing across
 * concurrent sessions, permission resolution, and shared-process crash recovery.
 */
export class AcpClient {
  private readonly store: SessionStore;
  private readonly debugLogger: DebugLogger;
  private readonly isolated: boolean;
  private readonly spawnFn: typeof spawn;
  private readonly killGraceMs: number;
  private readonly autoCompactOverride: string | undefined;

  private child: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private startPromise: Promise<void> | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private intentionallyStopped = false;
  private consecutiveCrashCount = 0;
  private lastCrashAt = 0;

  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly activeTurns = new Map<string, ActiveTurnEntry>();
  private readonly rehydratingSessions = new Set<string>();
  /** Sessions closed via `session/close`; crash recovery must never reload them. */
  private readonly closedSessions = new Set<string>();
  /** Whether the running `agy acp` advertised `promptCapabilities.image`. */
  private imagePromptsSupported = false;

  constructor(options: AcpClientOptions) {
    this.store = options.store;
    this.debugLogger = options.debugLogger;
    this.isolated = options.isolated ?? false;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.autoCompactOverride = parseAutoCompactOverride(options.autoCompactOverride)?.normalized;
  }

  async start(): Promise<void> {
    if (this.connection && !this.connection.signal.aborted) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.intentionallyStopped = false;
    const promise = this.spawnAndInitialize();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  /**
   * Shut down cleanly: send `session/cancel` for every in-flight turn, close the
   * connection, SIGTERM `agy acp`, and SIGKILL it if it is still alive after the
   * grace period.
   */
  async stop(): Promise<void> {
    if (this.intentionallyStopped && this.connection === null && this.child === null) {
      return;
    }
    this.intentionallyStopped = true;

    const cancelConn = this.connection;
    if (cancelConn && !cancelConn.signal.aborted) {
      const inFlight = new Set<string>(this.activeTurns.keys());
      for (const session of this.store.listSessions()) {
        if (IN_FLIGHT_STATUSES.has(session.status)) {
          inFlight.add(session.sessionId);
        }
      }
      if (inFlight.size > 0) {
        await Promise.race([
          Promise.allSettled(
            [...inFlight].map((sessionId) =>
              cancelConn.agent.notify(methods.agent.session.cancel, { sessionId }),
            ),
          ),
          delay(SHUTDOWN_CANCEL_TIMEOUT_MS),
        ]);
      }
    }

    this.resolveAllPendingPermissionsCancelled();

    for (const turn of this.activeTurns.values()) {
      turn.closed = true;
      turn.finishOnClose();
    }
    this.activeTurns.clear();

    const conn = this.connection;
    const child = this.child;
    this.connection = null;
    this.child = null;

    this.teardownChildAndConnection(child, conn, { kill: false });
    const terminated = child ? terminateChild(child, this.killGraceMs) : Promise.resolve();

    if (this.recoveryPromise) {
      await this.recoveryPromise.catch(() => {});
    }
    await terminated;
  }

  /**
   * Synchronous last-resort teardown for the process `exit` handler, where no
   * asynchronous work can run: SIGTERM the child right away.
   */
  stopSync(): void {
    this.intentionallyStopped = true;
    const conn = this.connection;
    const child = this.child;
    this.connection = null;
    this.child = null;
    this.teardownChildAndConnection(child, conn);
  }

  async createSession(cwd: string): Promise<string> {
    await this.waitForRecovery();
    const conn = this.requireConnection();
    const response = await conn.agent.request<RawNewSessionResponse>(
      methods.agent.session.new,
      { cwd, mcpServers: [] },
    );

    const metadata = extractSessionMetadata(response);
    const session: SessionState = {
      sessionId: response.sessionId,
      cwd,
      status: "idle",
      ...metadata,
      availableCommands: [],
      entries: [],
      activeTurn: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    };
    this.store.upsertSession(session);
    return response.sessionId;
  }

  async listSessions(): Promise<ListedSession[]> {
    await this.waitForRecovery();
    const conn = this.requireConnection();

    const collected: ListedSession[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      const response = await conn.agent.request<ListSessionsResponse>(
        methods.agent.session.list,
        cursor ? { cursor } : {},
      );
      for (const info of response.sessions) {
        collected.push({
          sessionId: info.sessionId,
          cwd: info.cwd,
          ...(typeof info.title === "string" ? { title: info.title } : {}),
          ...(typeof info.updatedAt === "string" ? { updatedAt: info.updatedAt } : {}),
        });
      }

      const nextCursor = response.nextCursor;
      if (typeof nextCursor !== "string" || nextCursor.length === 0 || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return collected;
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    // An explicit resume reopens a previously closed session.
    this.closedSessions.delete(sessionId);
    await this.waitForRecovery();
    await this.loadSessionInternal(sessionId, cwd);
  }

  /** True when `agy acp` advertised `promptCapabilities.image` at initialize. */
  supportsImagePrompts(): boolean {
    return this.imagePromptsSupported;
  }

  async sendPrompt(
    sessionId: string,
    text: string,
    attachments: PromptAttachments = {},
  ): Promise<void> {
    const images = attachments.images ?? [];
    await this.waitForRecovery();
    if (images.length > 0 && !this.imagePromptsSupported) {
      throw new Error(IMAGES_UNSUPPORTED_MESSAGE);
    }
    const conn = this.requireConnection();

    let resolveClosed!: () => void;
    const closedByCloseSession = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const turnToken: ActiveTurnEntry = {
      closed: false,
      finishOnClose: resolveClosed,
    };
    this.activeTurns.set(sessionId, turnToken);
    this.store.beginTurn(sessionId, attachments.displayText ?? text);

    const textBlocks: ContentBlock[] =
      text.length > 0 || images.length === 0 ? [{ type: "text" as const, text }] : [];
    const imageBlocks: ContentBlock[] = images.map((image) => ({
      type: "image" as const,
      data: image.data,
      mimeType: image.mimeType,
    }));
    // When the user led with the image, keep that order so text like "/x" is never
    // the first block of a prompt that was not a command.
    const prompt: ContentBlock[] = attachments.imagesFirst
      ? [...imageBlocks, ...textBlocks]
      : [...textBlocks, ...imageBlocks];
    const promptPromise = conn.agent.request<PromptResponse>(
      methods.agent.session.prompt,
      {
        sessionId,
        prompt,
      },
    );
    const mappedPrompt = promptPromise.then((response) => ({
      kind: "response" as const,
      response,
    }));
    // Prevent an unhandled rejection if closeSession wins the race and the transport later closes.
    mappedPrompt.catch(() => {});

    try {
      const result = await Promise.race([
        mappedPrompt,
        closedByCloseSession.then(() => ({ kind: "closed" as const })),
      ]);

      if (result.kind === "closed" || turnToken.closed || this.intentionallyStopped) {
        return;
      }
      if (conn !== this.connection || conn.signal.aborted) {
        return;
      }
      const responseRecord = isRecord(result.response) ? result.response : undefined;
      const stopReason =
        typeof responseRecord?.stopReason === "string"
          ? responseRecord.stopReason
          : undefined;
      const normalizedReason = normalizeStopReason(stopReason);
      if (normalizedReason === "cancelled" || normalizedReason === "error") {
        this.resolvePermission(sessionId, { outcome: "cancelled" });
      }
      this.store.completeTurn(
        sessionId,
        stopReason,
        normalizeUsage(responseRecord?.usage),
      );
    } catch (error) {
      if (
        turnToken.closed ||
        this.intentionallyStopped ||
        conn !== this.connection ||
        conn.signal.aborted
      ) {
        return;
      }
      if (isRequestCancelledError(error)) {
        this.resolvePermission(sessionId, { outcome: "cancelled" });
        this.store.completeTurn(sessionId, "cancelled");
        return;
      }
      // Never drop a pending permission from the store without settling it.
      this.resolvePermission(sessionId, { outcome: "cancelled" });
      this.store.setSessionError(sessionId, formatErrorMessage(error));
      throw error;
    } finally {
      if (this.activeTurns.get(sessionId) === turnToken) {
        this.activeTurns.delete(sessionId);
      }
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.resolvePermission(sessionId, { outcome: "cancelled" });
    const conn = this.connection;
    if (!conn || conn.signal.aborted) {
      return;
    }
    await conn.agent.notify(methods.agent.session.cancel, { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    // Capture state and release local resources synchronously, so callers may
    // drop the session from the store right after calling this.
    this.closedSessions.add(sessionId);
    const turnToken = this.activeTurns.get(sessionId);
    const existing = this.store.getSession(sessionId);
    const isActive =
      turnToken !== undefined ||
      (existing !== undefined && IN_FLIGHT_STATUSES.has(existing.status));

    this.resolvePermission(sessionId, { outcome: "cancelled" });
    if (turnToken) {
      turnToken.closed = true;
      this.activeTurns.delete(sessionId);
    }

    try {
      await this.waitForRecovery();
      const conn = this.requireConnection();
      if (isActive) {
        await conn.agent.notify(methods.agent.session.cancel, { sessionId });
      }

      await conn.agent.request(methods.agent.session.close, { sessionId });
    } finally {
      turnToken?.finishOnClose();
      const afterClose = this.store.getSession(sessionId);
      if (afterClose && IN_FLIGHT_STATUSES.has(afterClose.status)) {
        this.store.completeTurn(sessionId, "cancelled");
      }
    }
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.waitForRecovery();
    const conn = this.requireConnection();
    await conn.agent.request("session/set_model", { sessionId, modelId });
    this.store.applySessionUpdate(sessionId, {
      sessionUpdate: "config_option_update",
      configId: "model",
      value: modelId,
    });
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    await this.waitForRecovery();
    const conn = this.requireConnection();
    const response = await conn.agent.request<SetSessionConfigOptionResponse | undefined>(
      methods.agent.session.setConfigOption,
      { sessionId, configId, value },
    );
    if (response && Array.isArray(response.configOptions)) {
      this.store.applySessionUpdate(sessionId, {
        sessionUpdate: "config_option_update",
        configOptions: response.configOptions,
      });
      return;
    }
    this.store.applySessionUpdate(sessionId, {
      sessionUpdate: "config_option_update",
      configId,
      value,
    });
  }

  resolvePermission(sessionId: string, outcome: RequestPermissionOutcome): void {
    const entry = this.pendingPermissions.get(sessionId);
    if (entry) {
      this.pendingPermissions.delete(sessionId);
      entry.cleanup?.();
      entry.resolve({ outcome });
    }
    if (this.store.getSession(sessionId)?.pendingPermission != null) {
      this.store.setPendingPermission(sessionId, null);
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    const args = this.isolated ? ["acp", "--process-per-session"] : ["acp"];
    let child: ChildProcess;
    try {
      child = this.spawnFn("agy", args, {
        stdio: ["pipe", "pipe", "pipe"],
        ...(this.autoCompactOverride
          ? {
              env: {
                ...process.env,
                AGY_CLI_AUTO_COMPACT_OVERRIDE: this.autoCompactOverride,
              },
            }
          : {}),
      });
    } catch (error) {
      throw formatStartupError(error);
    }

    if (!child.stdin || !child.stdout) {
      this.teardownChildAndConnection(child, null);
      throw new Error("Spawned 'agy acp' process is missing stdio pipes.");
    }

    let stderrText = "";
    child.stderr?.on("data", (chunk) => {
      stderrText = appendTail(stderrText, chunk);
    });

    const rawStream = ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const stream = createLoggedStream(rawStream, this.debugLogger);

    const app = client({ name: "supergravity-cli" })
      .onNotification(
        SESSION_UPDATE_INTERNAL_METHOD,
        (raw) => raw as SessionNotification,
        ({ params }) => {
          this.handleSessionUpdate(params);
        },
      )
      .onRequest(
        methods.client.session.requestPermission,
        (raw) => raw as RequestPermissionRequest,
        ({ params, signal }): Promise<RequestPermissionResponse> =>
          this.handleRequestPermission(params, signal),
      );

    const conn = app.connect(stream);
    this.child = child;
    this.connection = conn;

    let initialized = false;
    let deathHandled = false;

    const handleChildDeath = (reasonError?: Error) => {
      if (deathHandled) {
        return;
      }
      deathHandled = true;

      if (!initialized) {
        conn.close(reasonError ?? new Error("agy acp exited before initialization completed"));
        return;
      }
      if (this.intentionallyStopped || this.child !== child) {
        return;
      }
      this.handleUnexpectedExit(child, conn);
    };

    child.on("error", (error) => {
      handleChildDeath(error);
    });
    child.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildDeath(new Error(`agy acp exited with ${detail}`));
    });
    child.once("close", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`;
      handleChildDeath(new Error(`agy acp closed with ${detail}`));
    });

    try {
      const initRequest: InitializeRequest = {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "supergravity-cli", version: "0.1.0" },
      };
      const initResponse = await conn.agent.request<InitializeResponse>(
        methods.agent.initialize,
        initRequest,
      );
      this.imagePromptsSupported =
        initResponse?.agentCapabilities?.promptCapabilities?.image === true;
      initialized = true;
    } catch (error) {
      if (this.child === child) {
        this.child = null;
      }
      if (this.connection === conn) {
        this.connection = null;
      }
      this.teardownChildAndConnection(child, conn);
      throw formatStartupError(error, stderrText);
    }
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    if (
      !notification ||
      typeof notification.sessionId !== "string" ||
      this.closedSessions.has(notification.sessionId)
    ) {
      return;
    }
    const update = notification.update as unknown;
    if (
      this.rehydratingSessions.has(notification.sessionId) &&
      isRecord(update) &&
      typeof update.sessionUpdate === "string" &&
      REPLAY_CONTENT_UPDATES.has(update.sessionUpdate)
    ) {
      return;
    }
    this.store.applySessionUpdate(notification.sessionId, update);
  }

  private handleRequestPermission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    const { sessionId, toolCall, options } = params;
    this.resolvePermission(sessionId, { outcome: "cancelled" });

    return new Promise<RequestPermissionResponse>((resolve) => {
      let settled = false;
      const settle = (response: RequestPermissionResponse) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(response);
      };

      const onAbort = () => {
        if (this.pendingPermissions.get(sessionId)?.resolve === settle) {
          this.pendingPermissions.delete(sessionId);
          this.store.setPendingPermission(sessionId, null);
        }
        settle({ outcome: { outcome: "cancelled" } });
      };

      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingPermissions.set(sessionId, {
        resolve: settle,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      });

      const mappedOptions: PermissionOption[] = Array.isArray(options)
        ? options.map((opt) => ({
            optionId: opt.optionId,
            name: opt.name,
            kind: opt.kind,
          }))
        : [];

      const content = normalizePermissionContent(toolCall.content);
      this.store.setPendingPermission(sessionId, {
        sessionId,
        toolCallId: toolCall.toolCallId,
        ...(typeof toolCall.title === "string" ? { title: toolCall.title } : {}),
        ...(typeof toolCall.name === "string" ? { name: toolCall.name } : {}),
        ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
        ...(content.length > 0 ? { content } : {}),
        options: mappedOptions,
      });
    });
  }

  private async loadSessionInternal(
    sessionId: string,
    cwd: string,
    connOverride?: ClientConnection,
  ): Promise<void> {
    const conn = connOverride ?? this.requireConnection();
    const existingBefore = this.store.getSession(sessionId);
    const isExisting = existingBefore !== undefined;

    if (isExisting) {
      this.rehydratingSessions.add(sessionId);
    } else {
      this.store.upsertSession({
        sessionId,
        cwd,
        status: "idle",
        modelId: "",
        availableModels: [],
        modeId: "",
        availableModes: [],
        thoughtLevel: "",
        availableThoughtLevels: [],
        availableCommands: [],
        entries: [],
        activeTurn: null,
        pendingPermission: null,
        turnUsage: null,
        contextUsage: null,
      });
    }

    try {
      const response = await conn.agent.request<RawLoadSessionResponse>(
        methods.agent.session.load,
        { sessionId, cwd, mcpServers: [] },
      );

      const current = this.store.getSession(sessionId) ?? existingBefore;
      if (!current) {
        return;
      }

      const metadata = extractSessionMetadata(response, current);
      let nextEntries = current.entries;
      let nextActiveTurn = current.activeTurn;
      let nextStatus: SessionStatus = current.status;

      if (!isExisting) {
        if (
          nextActiveTurn &&
          (nextActiveTurn.text.length > 0 ||
            (nextActiveTurn.thought?.length ?? 0) > 0 ||
            nextActiveTurn.toolCalls.length > 0)
        ) {
          nextEntries = [...nextEntries, nextActiveTurn];
        }
        nextActiveTurn = null;
        nextStatus = "idle";
      } else if (current.status === "error") {
        nextStatus = "idle";
      }

      this.store.upsertSession({
        ...current,
        ...metadata,
        status: nextStatus,
        entries: nextEntries,
        activeTurn: nextActiveTurn,
        errorMessage: nextStatus === "error" ? current.errorMessage : undefined,
      });
    } catch (error) {
      if (!isExisting) {
        this.store.removeSession(sessionId);
      }
      throw error;
    } finally {
      this.rehydratingSessions.delete(sessionId);
    }
  }

  private handleUnexpectedExit(deadChild: ChildProcess, deadConn: ClientConnection): void {
    for (const turn of this.activeTurns.values()) {
      turn.closed = true;
      turn.finishOnClose();
    }
    this.activeTurns.clear();

    this.store.markAllInFlightInterrupted(
      "agy acp exited unexpectedly; restarting and reloading sessions...",
    );
    this.resolveAllPendingPermissionsCancelled();

    if (this.child === deadChild) {
      this.child = null;
    }
    if (this.connection === deadConn) {
      this.connection = null;
    }
    deadConn.close(new Error("agy acp exited unexpectedly"));

    const now = Date.now();
    if (now - this.lastCrashAt < CRASH_WINDOW_MS) {
      this.consecutiveCrashCount += 1;
    } else {
      this.consecutiveCrashCount = 1;
    }
    this.lastCrashAt = now;

    if (this.consecutiveCrashCount > MAX_CONSECUTIVE_CRASHES) {
      for (const session of this.store.listSessions()) {
        this.store.setSessionError(
          session.sessionId,
          "agy acp crashed repeatedly and could not be recovered.",
        );
      }
      return;
    }

    const runRecovery = async () => {
      if (this.intentionallyStopped) {
        return;
      }
      try {
        await this.spawnAndInitialize();
      } catch (error) {
        if (this.intentionallyStopped) {
          return;
        }
        const message = formatErrorMessage(error);
        for (const session of this.store.listSessions()) {
          this.store.setSessionError(session.sessionId, message);
        }
        return;
      }

      const recoveryConn = this.connection;
      if (!recoveryConn || recoveryConn.signal.aborted) {
        return;
      }

      const sessions = this.store.listSessions();
      for (const session of sessions) {
        if (
          this.intentionallyStopped ||
          this.connection !== recoveryConn ||
          recoveryConn.signal.aborted
        ) {
          return;
        }
        if (this.closedSessions.has(session.sessionId)) {
          continue;
        }
        try {
          await this.loadSessionInternal(session.sessionId, session.cwd, recoveryConn);
        } catch (error) {
          if (
            this.intentionallyStopped ||
            this.connection !== recoveryConn ||
            recoveryConn.signal.aborted
          ) {
            return;
          }
          this.store.setSessionError(session.sessionId, formatErrorMessage(error));
        }
      }
    };

    const previous = this.recoveryPromise ?? Promise.resolve();
    const recovery = previous.then(runRecovery, runRecovery).finally(() => {
      if (this.recoveryPromise === recovery) {
        this.recoveryPromise = null;
      }
    });
    this.recoveryPromise = recovery;
  }

  private resolveAllPendingPermissionsCancelled(): void {
    for (const sessionId of [...this.pendingPermissions.keys()]) {
      this.resolvePermission(sessionId, { outcome: "cancelled" });
    }
  }

  private teardownChildAndConnection(
    child: ChildProcess | null,
    conn: ClientConnection | null,
    { kill = true }: { kill?: boolean } = {},
  ): void {
    try {
      conn?.close();
    } catch {
      // Ignore connection close errors during teardown.
    }
    if (!child) {
      return;
    }
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors during teardown.
    }
    if (kill && !child.killed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill errors if process already exited.
      }
    }
  }

  private async waitForRecovery(): Promise<void> {
    while (this.recoveryPromise) {
      await this.recoveryPromise;
    }
  }

  private requireConnection(): ClientConnection {
    if (!this.connection || this.connection.signal.aborted) {
      throw new Error("ACP client is not connected. Call start() first.");
    }
    return this.connection;
  }
}
