import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ContentBlock,
  type ClientConnection,
  type InitializeRequest,
  type InitializeResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { DebugLogger } from "./debug-log.js";
import { IMAGES_UNSUPPORTED_MESSAGE } from "../input/clipboard.js";
import { runAgyCommand } from "./agy-command.js";
import { parseAccountTier, parseInitializeResponse, type AccountTier, type AgentInfo } from "./agent-info.js";
import {
  addDirectoryLifecycle,
  forkSessionLifecycle,
  logoutLifecycle,
  listAllSessions,
  storedDirectories,
  type ListedSession,
} from "./session-lifecycle.js";
export type { ListedSession };
import {
  appendTail,
  createLoggedStream,
  delay,
  SESSION_UPDATE_INTERNAL_METHOD,
  teardownChildAndConnection,
  terminateChild,
} from "./agy-process.js";
import { formatStartupError } from "./startup-errors.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import {
  createSessionState,
  normalizeStopReason,
  type SessionStore,
} from "../store/session-store.js";
import {
  extractSessionMetadata,
  parseSessionConfig,
  parseSingleConfigValue,
  type RawLoadSessionResponse,
  type RawNewSessionResponse,
} from "./session-config.js";
import { normalizeTurnUsage } from "./usage.js";
import type {
  PermissionContent,
  PermissionOption,
  PromptAttachments,
  SessionStatus,
} from "../types/acp.js";
import { isRecord, errorMessage } from "../util/guards.js";
import { compareSemver, extractVersion } from "../util/semver.js";

export interface AcpClientOptions {
  store: SessionStore;
  debugLogger: DebugLogger;
  isolated?: boolean;
  spawnFn?: typeof spawn;
  /** How long `stop()` waits after SIGTERM before sending SIGKILL (default 2000ms). */
  killGraceMs?: number;
  /** Parsed `AGY_CLI_AUTO_COMPACT_OVERRIDE` forwarded to the `agy acp` env. */
  autoCompactOverride?: ParsedAutoCompactOverride;
}

export type AgyAvailabilityResult =
  | { ok: true; version?: string }
  | { ok: false; error: string };

interface PendingPermissionEntry {
  resolve: (response: RequestPermissionResponse) => void;
  cleanup?: () => void;
}

interface ActiveTurnEntry {
  closed: boolean;
  finishOnClose: () => void;
}

const MINIMUM_AGY_VERSION = "1.5.0";
const MAX_CONSECUTIVE_CRASHES = 3;
const CRASH_WINDOW_MS = 5000;
const DEFAULT_KILL_GRACE_MS = 2000;
/** Upper bound on flushing `session/cancel` notifications during shutdown. */
const SHUTDOWN_CANCEL_TIMEOUT_MS = 500;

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

function isRequestCancelledError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32800) {
    return true;
  }
  return isRecord(error) && error.code === -32800;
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
export async function checkAgyAvailability(
  spawnFn: typeof spawn = spawn,
): Promise<AgyAvailabilityResult> {
  const result = await runAgyCommand(["acp", "--help"], {
    output: { maxBytes: 4096, onOverflow: "tail" },
    spawnImpl: spawnFn,
  }).promise;

  if (result.kind === "spawn_error") {
    if (result.sync) {
      return {
        ok: false,
        error: `Unable to launch Antigravity CLI ('agy'): ${errorMessage(result.error)}. Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ so 'agy acp' is available.`,
      };
    }
    return {
      ok: false,
      error: `Antigravity CLI ('agy') could not be executed (${errorMessage(result.error)}). Install Antigravity CLI v${MINIMUM_AGY_VERSION}+ and ensure 'agy' is on your PATH.`,
    };
  }
  if (result.kind !== "exit") {
    return { ok: false, error: "'agy acp --help' did not complete." };
  }

  const { code, signal, stdout, stderr } = result;
  if (code !== 0) {
    const reason =
      stderr.trim() || (signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`);
    return {
      ok: false,
      error: `'agy acp --help' failed (${reason}). Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
    };
  }

  const version = extractVersion(`${stdout}\n${stderr}`);
  if (version && compareSemver(version, MINIMUM_AGY_VERSION) < 0) {
    return {
      ok: false,
      error: `Detected 'agy' v${version}, but Supergravity requires Antigravity CLI (agy) v${MINIMUM_AGY_VERSION}+ with ACP support.`,
    };
  }
  return version ? { ok: true, version } : { ok: true };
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
  private readonly reloadingSessions = new Set<string>();
  private agentInfo: AgentInfo = parseInitializeResponse(undefined);
  private loggedOutMessage: string | null = null;

  constructor(options: AcpClientOptions) {
    this.store = options.store;
    this.debugLogger = options.debugLogger;
    this.isolated = options.isolated ?? false;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.autoCompactOverride = options.autoCompactOverride?.normalized;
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

    teardownChildAndConnection(child, conn, { kill: false });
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
    teardownChildAndConnection(child, conn);
  }

  async createSession(cwd: string): Promise<string> {
    await this.waitForRecovery();
    const conn = this.requireConnection();
    const response = await conn.agent.request<RawNewSessionResponse>(
      methods.agent.session.new,
      { cwd, mcpServers: [] },
    );

    this.store.upsertSession(
      createSessionState(response.sessionId, cwd, extractSessionMetadata(response)),
    );
    this.noteAccountTier(response);
    return response.sessionId;
  }

  async listSessions(): Promise<ListedSession[]> {
    await this.waitForRecovery();
    return listAllSessions(this.requireConnection());
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    // An explicit resume reopens a previously closed session.
    this.closedSessions.delete(sessionId);
    await this.waitForRecovery();
    // An open session reloads from a clean transcript so the replay is applied once,
    // unless a turn is running: then keep the live transcript and ignore the replay.
    const reapply = this.store.getSession(sessionId) !== undefined && !this.activeTurns.has(sessionId);
    if (reapply) {
      this.store.resetTranscript(sessionId);
    }
    await this.loadSessionInternal(sessionId, cwd, {
      replay: reapply || this.store.getSession(sessionId) === undefined ? "apply" : "suppress",
    });
  }

  /**
   * `/reload`: clear the open session's transcript and replay agy's stored history.
   * Rejects while a turn is in flight. Sends no prompt text.
   */
  async reloadSession(sessionId: string): Promise<void> {
    await this.waitForRecovery();
    const session = this.store.getSession(sessionId);
    if (!session) {
      throw new Error("No active session");
    }
    if (this.activeTurns.has(sessionId)) {
      throw new Error("Wait for the turn to finish before /reload");
    }
    if (this.reloadingSessions.has(sessionId)) {
      throw new Error("A reload is already running");
    }
    const snapshot = {
      entries: session.entries,
      activeTurn: session.activeTurn,
      taskSteps: session.taskSteps,
    };
    try {
      this.reloadingSessions.add(sessionId);
      this.closedSessions.delete(sessionId);
      this.store.resetTranscript(sessionId);
      await this.loadSessionInternal(sessionId, session.cwd, { replay: "apply" });
    } catch (error) {
      this.store.restoreTranscript(sessionId, snapshot);
      throw new Error(`${errorMessage(error)}. Try /reload again.`);
    } finally {
      this.reloadingSessions.delete(sessionId);
    }
  }

  /** `/fork`: copy a session into a new one; returns the new session id. Sends no prompt. */
  async forkSession(sessionId: string): Promise<string> {
    await this.waitForRecovery();
    return forkSessionLifecycle({
      conn: this.requireConnection(),
      store: this.store,
      info: this.agentInfo,
      sourceId: sessionId,
      turnActive: this.activeTurns.has(sessionId),
      loadApply: (newId, cwd) => this.loadSessionInternal(newId, cwd, { replay: "apply" }),
      onResponse: (response) => this.noteAccountTier(response),
    });
  }

  /** Whether `/logout` has already succeeded for this process. */
  isLoggedOut(): boolean {
    return this.loggedOutMessage !== null;
  }

  /** `/logout`: ACP `logout`, then block further prompts. Resolves with the banner text. */
  async logout(): Promise<string> {
    if (this.loggedOutMessage !== null) {
      return this.loggedOutMessage;
    }
    await this.waitForRecovery();
    const message = await logoutLifecycle({
      conn: this.requireConnection(),
      store: this.store,
      info: this.agentInfo,
    });
    this.loggedOutMessage = message;
    return message;
  }

  /** Plan tier from the latest `session/new`, `session/load` or `session/fork` response. */
  getAccountTier(): AccountTier | null {
    return this.store.getAccountTier();
  }

  private noteAccountTier(response: unknown): void {
    this.store.setAccountTier(parseAccountTier((response as { _meta?: unknown } | null)?._meta));
  }

  /** `/add-dir`: attach another folder to an open session via `session/resume`. */
  async addDirectory(sessionId: string, absPath: string): Promise<void> {
    await this.waitForRecovery();
    return addDirectoryLifecycle({
      conn: this.requireConnection(),
      store: this.store,
      info: this.agentInfo,
      sessionId,
      absPath,
      turnActive: this.activeTurns.has(sessionId),
    });
  }

  /** Capabilities and identity from the last `initialize` response. */
  getAgentInfo(): AgentInfo {
    return this.agentInfo;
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
    if (this.loggedOutMessage) {
      throw new Error(this.loggedOutMessage);
    }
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
        normalizeTurnUsage(responseRecord?.usage),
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
      this.store.setSessionError(sessionId, errorMessage(error));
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
    this.store.applyConfig(sessionId, { modelId });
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
      this.store.applyConfig(sessionId, parseSessionConfig(response.configOptions));
      return;
    }
    this.store.applyConfig(sessionId, parseSingleConfigValue(configId, value));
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
      teardownChildAndConnection(child, null);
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
      this.agentInfo = parseInitializeResponse(initResponse);
      this.store.setAgentInfo(this.agentInfo);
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
      teardownChildAndConnection(child, conn);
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
    options: { replay: "apply" | "suppress" },
    connOverride?: ClientConnection,
  ): Promise<void> {
    const conn = connOverride ?? this.requireConnection();
    const existingBefore = this.store.getSession(sessionId);
    const isExisting = existingBefore !== undefined;
    const suppressReplay = isExisting && options.replay === "suppress";

    if (suppressReplay) {
      this.rehydratingSessions.add(sessionId);
    } else {
      this.store.upsertSession({
        ...createSessionState(sessionId, cwd),
        additionalDirectories: storedDirectories(this.store, sessionId),
      });
    }
    const additionalDirectories = storedDirectories(this.store, sessionId);

    try {
      const response = await conn.agent.request<RawLoadSessionResponse>(
        methods.agent.session.load,
        {
          sessionId,
          cwd,
          mcpServers: [],
          ...(additionalDirectories.length > 0 &&
          this.agentInfo.sessionCapabilities.additionalDirectories
            ? { additionalDirectories }
            : {}),
        },
      );

      const current = this.store.getSession(sessionId) ?? existingBefore;
      if (!current) {
        return;
      }

      this.noteAccountTier(response);
      const metadata = extractSessionMetadata(response, current);
      this.store.finishLoad(sessionId, metadata, { replayed: suppressReplay });
    } catch (error) {
      this.store.abortLoad(sessionId);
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
        const message = errorMessage(error);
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
          await this.loadSessionInternal(session.sessionId, session.cwd, { replay: "suppress" }, recoveryConn);
        } catch (error) {
          if (
            this.intentionallyStopped ||
            this.connection !== recoveryConn ||
            recoveryConn.signal.aborted
          ) {
            return;
          }
          this.store.setSessionError(session.sessionId, errorMessage(error));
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
