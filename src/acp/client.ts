import { spawn, type ChildProcess } from "node:child_process";
import {
  methods,
  type ClientConnection,
  type McpServer,
  type RequestPermissionOutcome,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { CATALOG_VERIFIED_AGY, compareCatalog } from "../domain/models.js";
import { checkAgyAvailability, type AgyAvailabilityResult } from "./agy-command.js";
import { parseAccountTier, parseInitializeResponse, type AccountTier, type AgentInfo } from "./agent-info.js";
import type { DebugLogger } from "./debug-log.js";
import { OrchestratorManager, type OrchestratorTaskLimits } from "./orchestrator.js";
import { PermissionBroker } from "./permissions.js";
import { extractSessionMetadata, normalizePermissionContent, type RawNewSessionResponse } from "./session-config.js";
import {
  addDirectoryLifecycle,
  closeSessionLifecycle,
  collectInFlightSessionIds,
  forkSessionLifecycle,
  listAllSessions,
  loadSessionLifecycle,
  logoutLifecycle,
  rehydrateSessionsLifecycle,
  reloadSessionLifecycle,
  preemptHiddenTurn,
  sendPromptLifecycle,
  setConfigOptionLifecycle,
  type ActiveTurnEntry,
  type ListedSession,
} from "./session-lifecycle.js";
import { AgyTransport } from "./transport.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import { createSessionState, type SessionStore } from "../store/session-store.js";
import type { AvailableModel, PromptAttachments } from "../types/acp.js";
import { errorMessage, isRecord } from "../util/guards.js";

export { checkAgyAvailability, normalizePermissionContent };
export type { AgyAvailabilityResult, ListedSession };

export interface AcpClientOptions {
  store: SessionStore;
  debugLogger: DebugLogger;
  isolated?: boolean;
  spawnFn?: typeof spawn;
  /** How long `stop()` waits after SIGTERM before sending SIGKILL (default 2000ms). */
  killGraceMs?: number;
  /** Parsed `AGY_CLI_AUTO_COMPACT_OVERRIDE` forwarded to the `agy acp` env. */
  autoCompactOverride?: ParsedAutoCompactOverride;
  /** Client version advertised in `initialize.clientInfo.version`. */
  appVersion?: string;
  /** Initial orchestrator configuration. */
  orchestratorConfig?: OrchestratorConfig;
  /** Optional overrides for background task queue and retention limits. */
  orchestratorTaskLimits?: Partial<OrchestratorTaskLimits>;
  /** Optional clock override (primarily for tests). */
  now?: () => number;
  /** Optional environment passed to spawned `agy acp` processes (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface RestartOptions {
  /** Updated `AGY_CLI_AUTO_COMPACT_OVERRIDE` to apply to the respawned `agy acp` process. */
  autoCompactOverride?: ParsedAutoCompactOverride | null;
}

interface RestartState {
  promise: Promise<void>;
  spawnedWith?: { autoCompactOverride: string | undefined };
}

const MAX_CONSECUTIVE_CRASHES = 3;
/**
 * A crash belongs to the current recovery episode while a recovery runs or
 * within this long after one settled; past it, agy counts as stable again.
 */
const STABLE_AFTER_RECOVERY_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 2000;
const KEEPALIVE_YIELDED = "The keepalive yielded to a prompt.";

const REPLAY_CONTENT_UPDATES: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "tool_call",
  "tool_call_update",
]);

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
  private autoCompactOverride: string | undefined;
  private readonly appVersion: string;
  private readonly transport = new AgyTransport();
  private readonly permissions: PermissionBroker;
  readonly orchestrator: OrchestratorManager;

  private stopPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private transportReadyPromise: Promise<void> | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private restartState: RestartState | null = null;
  private readonly sessionRecoveryPromises = new Map<string, Promise<void>>();
  private intentionallyStopped = false;
  private stopGeneration = 0;
  private consecutiveCrashCount = 0;
  private lastRecoverySettledAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv | undefined;

  private readonly activeTurns = new Map<string, ActiveTurnEntry>();
  private readonly rehydratingSessions = new Set<string>();
  /** Sessions closed via `session/close`; crash recovery must never reload them. */
  private readonly closedSessions = new Set<string>();
  /** Real prompts per session still waiting for recovery, a load or a keepalive to yield. */
  private readonly realPromptsWaiting = new Map<string, number>();
  private imagePromptsSupported = false;
  private readonly sessionLoads = new Map<string, Promise<void>>();
  private agentInfo: AgentInfo = parseInitializeResponse(undefined);
  private loggedOutMessage: string | null = null;
  private catalogLoggedForConn: ClientConnection | null = null;

  constructor(options: AcpClientOptions) {
    this.store = options.store;
    this.debugLogger = options.debugLogger;
    this.isolated = options.isolated ?? false;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.autoCompactOverride = options.autoCompactOverride?.normalized;
    this.appVersion = options.appVersion ?? "0.1.0";
    this.now = options.now ?? Date.now;
    this.env = options.env;
    this.permissions = new PermissionBroker(options.store);
    this.orchestrator = new OrchestratorManager({
      store: this.store,
      client: {
        createBuilderSession: (cwd) => this.createBuilderSession(cwd),
        sendPrompt: (sid, text, attachments) => this.sendPrompt(sid, text, attachments),
        cancelTurn: (sid) => this.cancelTurn(sid),
        closeSession: (sid) => this.closeSession(sid),
        setModel: (sid, modelId) => this.setModel(sid, modelId),
        setConfigOption: (sid, configId, value) => this.setConfigOption(sid, configId, value),
      },
      ...(options.orchestratorConfig ? { config: options.orchestratorConfig } : {}),
      ...(options.orchestratorTaskLimits ? { taskLimits: options.orchestratorTaskLimits } : {}),
      ...(options.now ? { now: options.now } : {}),
      onBridgeEvent: (event) => this.debugLogger.log("mcp", event),
      onBridgeSecret: (secret) => {
        this.transport.registerBridgeSecret(secret);
        this.debugLogger.redact(secret);
      },
    });
  }

  updateOrchestratorConfig(config: OrchestratorConfig): void {
    this.orchestrator.updateConfig(config);
  }

  async start(): Promise<void> {
    while (this.stopPromise) await this.stopPromise;
    if (this.transportReadyPromise) {
      await this.waitForTransportReady();
      if (this.intentionallyStopped || !this.transport.isConnected()) {
        throw new Error("agy acp stopped before startup completed");
      }
      return;
    }
    if (this.startPromise) return this.startPromise;
    if (this.transport.isConnected()) return;
    this.intentionallyStopped = false;
    const promise = this.spawnAndInitialize();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) this.startPromise = null;
    }
  }

  /** Cancel in-flight turns, close the connection, SIGTERM `agy acp`, and SIGKILL after grace. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopGeneration += 1;
    this.intentionallyStopped = true;
    const starting = this.startPromise;
    const restarting = this.restartState?.promise;
    const stopping = (async () => {
      try {
        await this.orchestrator.stop();
      } catch {
        // Still shut down the ACP transport even if the orchestrator bridge failed to stop.
      }
      const inFlight = collectInFlightSessionIds(this.activeTurns, this.store);
      await this.transport.cancelInFlightAndStop(
        inFlight,
        this.killGraceMs,
        () => this.clearInFlightState(),
        this.recoveryPromise,
      );
      await Promise.allSettled([starting, restarting]);
    })().finally(() => {
      this.stopPromise = null;
    });
    this.stopPromise = stopping;
    return stopping;
  }

  /** Synchronous last-resort teardown for the process `exit` handler. */
  stopSync(): void {
    this.stopGeneration += 1;
    this.intentionallyStopped = true;
    // Fire and forget: synchronous teardown awaits nothing, and a failure is not a rejection.
    this.orchestrator.stop().catch(() => {});
    this.transport.teardown(true);
  }

  /**
   * `/restart`: cleanly stop `agy acp`, spawn and initialize a fresh process
   * (picking up any updated `autoCompactOverride`), and reload open sessions with replay.
   */
  restart(options?: RestartOptions): Promise<void> {
    if (this.stopPromise) return Promise.reject(new Error("agy acp is stopping"));
    if (options?.autoCompactOverride !== undefined) {
      this.autoCompactOverride = options.autoCompactOverride?.normalized;
    }

    const gen = this.stopGeneration;
    const ensureNotStopped = (): void => {
      if (this.stopGeneration !== gen) throw new Error("agy acp stopped during restart");
    };
    const running = this.restartState;
    if (running) {
      const spawnedWith = running.spawnedWith;
      if (!spawnedWith || spawnedWith.autoCompactOverride === this.autoCompactOverride) {
        return running.promise;
      }
      const promise = running.promise
        .then(() => {
          ensureNotStopped();
          this.restartState = null;
          if (spawnedWith.autoCompactOverride !== this.autoCompactOverride) return this.restart();
        })
        .finally(() => {
          if (this.restartState?.promise === promise) this.restartState = null;
        });
      this.restartState = { promise };
      return promise;
    }

    this.intentionallyStopped = true;
    this.orchestrator.cancelAllDelegations();
    const inFlight = collectInFlightSessionIds(this.activeTurns, this.store);
    const previousRecovery = this.recoveryPromise;

    const transportReady = this.transport
      .cancelInFlightAndStop(
        inFlight,
        this.killGraceMs,
        () => {
          this.clearInFlightState();
          if (inFlight.size > 0) {
            this.store.markAllInFlightInterrupted("Restarting agy acp...");
          }
        },
        previousRecovery,
      )
      .then(async () => {
        ensureNotStopped();
        this.orchestrator.resetLinks();
        this.consecutiveCrashCount = 0;
        this.lastRecoverySettledAt = Number.NEGATIVE_INFINITY;
        this.loggedOutMessage = null;
        this.intentionallyStopped = false;
        restartState.spawnedWith = { autoCompactOverride: this.autoCompactOverride };
        try {
          await this.spawnAndInitialize();
        } catch (error) {
          if (!this.intentionallyStopped) {
            const message = errorMessage(error);
            for (const session of this.store.listSessions()) {
              this.store.setSessionError(session.sessionId, message);
            }
          }
          throw error;
        }
      });
    this.transportReadyPromise = transportReady;

    const restartFlow = transportReady
      .then(async () => {
        await this.rehydrateAfterSpawn(transportReady, "apply");
        ensureNotStopped();
      })
      .finally(() => {
        if (this.transportReadyPromise === transportReady) this.transportReadyPromise = null;
        if (this.recoveryPromise === restartFlow) {
          this.recoveryPromise = null;
        }
        if (this.restartState === restartState) {
          this.restartState = null;
        }
      });

    const restartState: RestartState = { promise: restartFlow };
    this.recoveryPromise = restartFlow;
    this.restartState = restartState;
    return restartFlow;
  }

  async createSession(cwd: string, options?: { role?: "planner" | null }): Promise<string> {
    await this.waitForTransportReady();
    const conn = this.transport.requireConnection();
    const attachOrchestrator =
      options?.role === "planner" || (options?.role === undefined && this.orchestrator.getConfig().enabled);
    const { slotId, mcpServers } = attachOrchestrator
      ? await this.orchestrator.getMcpServersForNewSession()
      : { slotId: undefined, mcpServers: [] };
    let response: RawNewSessionResponse;
    try {
      response = await conn.agent.request<RawNewSessionResponse>(methods.agent.session.new, { cwd, mcpServers });
    } catch (error) {
      if (slotId) {
        this.orchestrator.unbindSession(slotId);
      }
      throw error;
    }
    const metadata = extractSessionMetadata(response);
    this.store.upsertSession(createSessionState(response.sessionId, cwd, metadata));
    this.noteAccountTier(response);
    if (attachOrchestrator) {
      this.orchestrator.bindParentSession(slotId, response.sessionId);
      this.orchestrator.registerParentSession(response.sessionId);
    }
    this.noteAvailableModels(metadata.availableModels);
    return response.sessionId;
  }

  private noteAvailableModels(models: readonly AvailableModel[]): void {
    this.orchestrator.updateAvailableModels(models);
    const conn = this.transport.connection;
    if (!this.debugLogger.filePath || !conn || this.catalogLoggedForConn === conn || models.length === 0) return;
    const diff = compareCatalog(models.map((m) => m.modelId));
    if (diff.unknown.length > 0 || diff.neverAdvertised.length > 0) {
      this.catalogLoggedForConn = conn;
      this.debugLogger.log("app", {
        event: "catalog_drift",
        verifiedAgy: CATALOG_VERIFIED_AGY,
        unknown: diff.unknown,
        neverAdvertised: diff.neverAdvertised,
      });
    }
  }

  async createBuilderSession(cwd: string): Promise<string> {
    await this.waitForTransportReady();
    const conn = this.transport.requireConnection();
    const response = await conn.agent.request<RawNewSessionResponse>(methods.agent.session.new, {
      cwd,
      mcpServers: [],
    });
    const metadata = extractSessionMetadata(response);
    this.store.upsertSession(createSessionState(response.sessionId, cwd, metadata));
    this.noteAccountTier(response);
    this.noteAvailableModels(metadata.availableModels);
    return response.sessionId;
  }

  async listSessions(): Promise<ListedSession[]> {
    await this.waitForRecovery();
    return listAllSessions(this.transport.requireConnection());
  }

  async loadSession(sessionId: string, cwd: string): Promise<void> {
    this.closedSessions.delete(sessionId);
    await this.waitForSessionRecovery(sessionId);
    await this.waitForSessionLoads(sessionId);
    if (this.closedSessions.has(sessionId)) return;
    const conn = this.transport.requireConnection();
    return this.trackSessionLoad(
      sessionId,
      this.runLoad(
        sessionId,
        cwd,
        {
          replay: this.activeTurns.has(sessionId) ? "suppress" : "apply",
        },
        conn,
      ),
    );
  }

  /** `/reload`: clear transcript and replay stored history. Rejects while a turn is in flight. */
  async reloadSession(sessionId: string): Promise<void> {
    await this.waitForSessionRecovery(sessionId);
    if (this.sessionLoads.has(sessionId)) throw new Error("A reload is already running");
    const conn = this.transport.requireConnection();
    await this.trackSessionLoad(
      sessionId,
      reloadSessionLifecycle({
        conn,
        store: this.store,
        sessionId,
        turnActive: this.activeTurns.has(sessionId),
        closedSessions: this.closedSessions,
        loadApply: (id, cwd) => this.runLoad(id, cwd, { replay: "apply" }, conn),
      }).then(() => this.orchestrator.resetParentSession(sessionId)),
    );
  }

  private async waitForSessionLoads(sessionId: string): Promise<void> {
    while (this.sessionLoads.has(sessionId)) {
      await this.sessionLoads.get(sessionId)?.catch(() => {});
      await this.waitForSessionRecovery(sessionId);
    }
  }

  private async trackSessionLoad(sessionId: string, load: Promise<void>): Promise<void> {
    this.sessionLoads.set(sessionId, load);
    try {
      await load;
    } finally {
      if (this.sessionLoads.get(sessionId) === load) this.sessionLoads.delete(sessionId);
    }
  }

  /** `/fork`: copy a session into a new one; returns the new session id. Sends no prompt. */
  async forkSession(sessionId: string): Promise<string> {
    await this.waitForSessionRecovery(sessionId);
    const isBuilder = this.orchestrator.isBuilderSession(sessionId);
    const isPlanner = !isBuilder && this.orchestrator.isPlannerSession(sessionId);
    const { slotId, mcpServers } = isPlanner
      ? await this.orchestrator.getMcpServersForNewSession()
      : { slotId: undefined, mcpServers: [] };
    try {
      const conn = this.transport.requireConnection();
      let forkCatalog: ReturnType<typeof extractSessionMetadata> | undefined;
      const forkedId = await forkSessionLifecycle({
        conn,
        store: this.store,
        info: this.agentInfo,
        sourceId: sessionId,
        turnActive: this.activeTurns.has(sessionId),
        mcpServers,
        loadApply: async (newId, cwd, additionalDirectories) => {
          await this.runLoad(newId, cwd, { replay: "apply", additionalDirectories, mcpServers }, conn);
          // Some agents supply the catalog only on fork. Prefer any list received during load.
          if (forkCatalog?.availableModels.length && this.store.getSession(newId)?.availableModels.length === 0) {
            const { availableModels, modelThoughtLevels } = forkCatalog;
            this.store.applyConfig(newId, { availableModels, modelThoughtLevels });
          }
        },
        onResponse: (response) => {
          this.noteAccountTier(response);
          forkCatalog = extractSessionMetadata(response);
          this.noteAvailableModels(forkCatalog.availableModels);
        },
      });
      if (isPlanner) {
        this.orchestrator.bindParentSession(slotId, forkedId);
        this.orchestrator.registerParentSession(forkedId);
      } else if (isBuilder) {
        this.store.setSessionRole(forkedId, "builder", this.store.getSession(sessionId)?.parentSessionId);
      }
      return forkedId;
    } catch (error) {
      if (slotId) {
        this.orchestrator.unbindSession(slotId);
      }
      throw error;
    }
  }

  isLoggedOut(): boolean {
    return this.loggedOutMessage !== null;
  }

  /** `/logout`: ACP `logout`, then block further prompts. Resolves with the banner text. */
  async logout(): Promise<string> {
    if (this.loggedOutMessage !== null) return this.loggedOutMessage;
    await this.waitForTransportReady();
    const message = await logoutLifecycle({
      conn: this.transport.requireConnection(),
      store: this.store,
      info: this.agentInfo,
    });
    this.loggedOutMessage = message;
    return message;
  }

  getAccountTier(): AccountTier | null {
    return this.store.getAccountTier();
  }

  /** `/add-dir`: attach another folder to an open session via `session/resume`. */
  async addDirectory(sessionId: string, absPath: string): Promise<void> {
    await this.waitForSessionRecovery(sessionId);
    return addDirectoryLifecycle({
      conn: this.transport.requireConnection(),
      store: this.store,
      info: this.agentInfo,
      sessionId,
      absPath,
      turnActive: this.activeTurns.has(sessionId),
      withAttachment: (request) => this.withPlannerAttachment(sessionId, request),
    });
  }

  getAgentInfo(): AgentInfo {
    return this.agentInfo;
  }

  supportsImagePrompts(): boolean {
    return this.imagePromptsSupported;
  }

  async sendPrompt(sessionId: string, text: string, attachments: PromptAttachments = {}): Promise<void> {
    if (this.loggedOutMessage) throw new Error(this.loggedOutMessage);
    const internal = attachments.internalKeepalive === true;
    const waiting = this.realPromptsWaiting;
    if (internal && (waiting.get(sessionId) ?? 0) > 0) throw new Error(KEEPALIVE_YIELDED);
    if (!internal) waiting.set(sessionId, (waiting.get(sessionId) ?? 0) + 1);
    try {
      // Waiting only when a keepalive must yield keeps the recovery check synchronous otherwise.
      if (this.activeTurns.has(sessionId)) await this.claimTurnSlot(sessionId, internal);
      await this.waitForSessionRecovery(sessionId);
      if (this.sessionLoads.has(sessionId)) {
        // A replay would mix into the new turn, and its end would drop the turn.
        await this.waitForSessionLoads(sessionId);
      }
      if (this.closedSessions.has(sessionId)) throw new Error("The session was closed.");
      if (this.loggedOutMessage) throw new Error(this.loggedOutMessage);
      // A keepalive that waited behind recovery or a load yields to a real prompt waiting too.
      if (internal && (waiting.get(sessionId) ?? 0) > 0) throw new Error(KEEPALIVE_YIELDED);
      if (this.activeTurns.has(sessionId)) await this.claimTurnSlot(sessionId, internal);
    } finally {
      if (!internal) {
        const left = (waiting.get(sessionId) ?? 1) - 1;
        if (left > 0) waiting.set(sessionId, left);
        else waiting.delete(sessionId);
      }
    }
    const conn = this.transport.requireConnection();
    if (!attachments.internalKeepalive) {
      this.orchestrator.noteRealPromptActivity(sessionId);
    }
    return sendPromptLifecycle({
      conn,
      isConnectionCurrent: () =>
        !this.intentionallyStopped && conn === this.transport.connection && !conn.signal.aborted,
      store: this.store,
      activeTurns: this.activeTurns,
      cancelPermissions: (sid) => this.permissions.cancelSession(sid),
      sessionId,
      text,
      attachments,
      imagePromptsSupported: this.imagePromptsSupported,
    });
  }

  /** Throws when a turn holds the session, except a keepalive, which a real prompt pre-empts. */
  private async claimTurnSlot(sessionId: string, internal: boolean): Promise<void> {
    const token = this.activeTurns.get(sessionId);
    if (!token) return;
    if (!internal && token.hidden) {
      await preemptHiddenTurn(token, () => this.cancelTurn(sessionId));
      const session = this.store.getSession(sessionId);
      if (
        token.closed ||
        !session ||
        session.pendingPermission ||
        (session.status !== "idle" && session.status !== "done")
      ) {
        throw new Error(session?.errorMessage ?? "The Planner refresh was interrupted.");
      }
      if (!this.activeTurns.has(sessionId)) return;
    }
    throw new Error("A turn is already active for this session.");
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.permissions.cancelSession(sessionId);
    const token = this.activeTurns.get(sessionId);
    if (token?.hidden) {
      // A keepalive never owns its Builders' work; cancel it once and leave them running.
      if (token.cancelSent) return;
      token.cancelSent = true;
      const conn = this.transport.connection;
      if (conn && !conn.signal.aborted) await conn.agent.notify(methods.agent.session.cancel, { sessionId });
      return;
    }
    const cancelChildren = this.orchestrator.cancelChildrenOf(sessionId);
    const conn = this.transport.connection;
    if (conn && !conn.signal.aborted) {
      await conn.agent.notify(methods.agent.session.cancel, { sessionId });
    }
    await cancelChildren;
  }

  async closeSession(sessionId: string): Promise<void> {
    this.closedSessions.add(sessionId);
    this.orchestrator.unbindSession(sessionId);
    await this.orchestrator.closeChildrenOf(sessionId);
    return closeSessionLifecycle({
      sessionId,
      store: this.store,
      activeTurns: this.activeTurns,
      closedSessions: this.closedSessions,
      cancelPermissions: (sid) => this.permissions.cancelSession(sid),
      waitForTransportReady: () => this.waitForTransportReady(),
      requireConnection: () => this.transport.requireConnection(),
    });
  }

  async setModel(sessionId: string, modelId: string): Promise<void> {
    await this.waitForSessionRecovery(sessionId);
    const conn = this.transport.requireConnection();
    await conn.agent.request("session/set_model", { sessionId, modelId });
    this.store.applyConfig(sessionId, { modelId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<void> {
    await this.waitForSessionRecovery(sessionId);
    return setConfigOptionLifecycle({
      conn: this.transport.requireConnection(),
      store: this.store,
      sessionId,
      configId,
      value,
    });
  }

  resolvePermission(sessionId: string, outcome: RequestPermissionOutcome, requestId?: string): void {
    this.permissions.resolve(sessionId, outcome, requestId);
  }

  private clearInFlightState(): void {
    this.permissions.cancelAll();
    for (const turn of this.activeTurns.values()) {
      turn.closed = true;
      turn.finishOnClose();
    }
    this.activeTurns.clear();
  }

  private noteAccountTier(response: unknown): void {
    this.store.setAccountTier(parseAccountTier((response as { _meta?: unknown } | null)?._meta));
  }

  private async runLoad(
    sessionId: string,
    cwd: string,
    options: {
      replay: "apply" | "suppress";
      additionalDirectories?: string[];
      mcpServers?: McpServer[];
    },
    connOverride?: ClientConnection,
  ): Promise<void> {
    // A fork owns its slot across both requests and binds it after the load.
    if (options.mcpServers) return this.sendLoad(sessionId, cwd, options, options.mcpServers, connOverride);
    return this.withPlannerAttachment(sessionId, (servers) =>
      this.sendLoad(sessionId, cwd, options, servers, connOverride),
    );
  }

  /** A load or resume can start its shim before answering, or even after failing. */
  private async withPlannerAttachment(
    sessionId: string,
    request: (servers: McpServer[]) => Promise<void>,
  ): Promise<void> {
    if (!this.orchestrator.isPlannerSession(sessionId)) return request([]);
    const { slotId, mcpServers } = await this.orchestrator.getMcpServersForNewSession();
    if (!slotId) {
      await request([]);
      this.orchestrator.detachSession(sessionId);
      return;
    }
    try {
      await request(mcpServers);
    } catch (error) {
      this.orchestrator.unbindSession(slotId);
      throw error;
    }
    if (this.closedSessions.has(sessionId)) {
      this.orchestrator.unbindSession(slotId);
      return;
    }
    this.orchestrator.bindParentSession(slotId, sessionId);
    this.orchestrator.registerParentSession(sessionId);
  }

  private sendLoad(
    sessionId: string,
    cwd: string,
    options: { replay: "apply" | "suppress"; additionalDirectories?: string[] },
    mcpServers: McpServer[],
    connOverride?: ClientConnection,
  ): Promise<void> {
    return loadSessionLifecycle({
      conn: connOverride ?? this.transport.requireConnection(),
      store: this.store,
      info: this.agentInfo,
      sessionId,
      cwd,
      replay: options.replay,
      mcpServers,
      ...(options.additionalDirectories ? { additionalDirectories: options.additionalDirectories } : {}),
      rehydratingSessions: this.rehydratingSessions,
      closedSessions: this.closedSessions,
      onResponse: (response) => {
        this.noteAccountTier(response);
        const metadata = extractSessionMetadata(response, this.store.getSession(sessionId));
        this.noteAvailableModels(metadata.availableModels);
      },
    });
  }

  private async spawnAndInitialize(): Promise<void> {
    const initResponse = await this.transport.spawnAndInitialize({
      isolated: this.isolated,
      spawnFn: this.spawnFn,
      debugLogger: this.debugLogger,
      appVersion: this.appVersion,
      killGraceMs: this.killGraceMs,
      ...(this.env ? { env: this.env } : {}),
      ...(this.autoCompactOverride ? { autoCompactOverride: this.autoCompactOverride } : {}),
      onSessionUpdate: (params) => this.handleSessionUpdate(params),
      onRequestPermission: (params, signal) => this.permissions.handleRequest(params, signal),
      onUnexpectedExit: (child, conn) => this.handleUnexpectedExit(child, conn),
      isStopped: () => this.intentionallyStopped,
    });
    if (!this.intentionallyStopped) this.orchestrator.resume();
    this.agentInfo = parseInitializeResponse(initResponse);
    this.store.setAgentInfo(this.agentInfo);
    this.imagePromptsSupported = initResponse?.agentCapabilities?.promptCapabilities?.image === true;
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
    const configUpdate = isRecord(update) && update.sessionUpdate === "config_option_update";
    const previous = configUpdate ? this.store.getSession(notification.sessionId)?.availableModels : undefined;
    this.store.applySessionUpdate(notification.sessionId, update);
    if (configUpdate) {
      const models = this.store.getSession(notification.sessionId)?.availableModels;
      if (models && models !== previous) this.noteAvailableModels(models);
    }
  }

  private handleUnexpectedExit(deadChild: ChildProcess, deadConn: ClientConnection): void {
    this.orchestrator.cancelAllDelegations();
    this.orchestrator.resetLinks();
    this.clearInFlightState();
    this.store.markAllInFlightInterrupted("agy acp exited unexpectedly; restarting and reloading sessions...", {
      tone: "error",
    });
    this.transport.clearDead(deadChild, deadConn);

    const sameEpisode =
      this.recoveryPromise !== null || this.now() - this.lastRecoverySettledAt < STABLE_AFTER_RECOVERY_MS;
    this.consecutiveCrashCount = sameEpisode ? this.consecutiveCrashCount + 1 : 1;
    if (this.consecutiveCrashCount > MAX_CONSECUTIVE_CRASHES) {
      for (const session of this.store.listSessions()) {
        this.store.setSessionError(
          session.sessionId,
          "agy acp crashed repeatedly and could not be recovered. Run /restart to try again.",
        );
      }
      return;
    }

    const previous = (this.recoveryPromise ?? Promise.resolve()).catch(() => {});
    const transportReady = previous.then(async () => {
      if (this.intentionallyStopped) return;
      await this.spawnAndInitialize();
    });
    this.transportReadyPromise = transportReady;

    const recovery = transportReady
      .then(() => this.rehydrateAfterSpawn(transportReady, "suppress"))
      .catch((error: unknown) => {
        if (this.intentionallyStopped) return;
        for (const session of this.store.listSessions()) {
          this.store.setSessionError(session.sessionId, errorMessage(error));
        }
      })
      .finally(() => {
        if (this.transportReadyPromise === transportReady) this.transportReadyPromise = null;
        if (this.recoveryPromise === recovery) {
          this.recoveryPromise = null;
          this.lastRecoverySettledAt = this.now();
        }
      });
    this.recoveryPromise = recovery;
  }

  private rehydrateAfterSpawn(ready: Promise<void>, replay: "apply" | "suppress"): Promise<void> | undefined {
    try {
      const conn = this.transport.connection;
      if (this.intentionallyStopped || !conn || conn.signal.aborted || this.transportReadyPromise !== ready) {
        return;
      }
      return rehydrateSessionsLifecycle({
        conn,
        store: this.store,
        closedSessions: this.closedSessions,
        sessionRecoveryPromises: this.sessionRecoveryPromises,
        sessionLoads: this.sessionLoads,
        isRecoveryActive: () =>
          !this.intentionallyStopped && this.transport.connection === conn && !conn.signal.aborted,
        loadSession: (session) => this.runLoad(session.sessionId, session.cwd, { replay }, conn),
        restoreOnError: replay === "apply",
      });
    } finally {
      // Publish per-session replay promises before releasing transport waiters.
      if (this.transportReadyPromise === ready) this.transportReadyPromise = null;
    }
  }

  private async waitForTransportReady(): Promise<void> {
    while (this.transportReadyPromise) await this.transportReadyPromise;
  }

  private async waitForSessionRecovery(sessionId: string): Promise<void> {
    while (this.transportReadyPromise || this.sessionRecoveryPromises.has(sessionId)) {
      if (this.transportReadyPromise) await this.transportReadyPromise;
      const pending = this.sessionRecoveryPromises.get(sessionId);
      if (pending) await pending;
    }
  }

  private async waitForRecovery(): Promise<void> {
    while (this.recoveryPromise) await this.recoveryPromise;
  }
}
