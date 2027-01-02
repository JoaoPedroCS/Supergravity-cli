import {
  methods,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type ListSessionsResponse,
  type McpServer,
  type PromptResponse,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk/unstable";
import {
  parseAbsolutePath,
  parseSessionId,
  requireSessionId,
  type AbsolutePath,
  type SessionId,
} from "../domain/ids.js";
import type { CheckpointCaptureHandle, CheckpointService } from "../git/checkpoints.js";
import { createSessionState, normalizeStopReason, type SessionStore } from "../store/session-store.js";
import type { PromptAttachments, SessionState, SessionStatus } from "../types/acp.js";
import { errorMessage, isRecord } from "../util/guards.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import {
  IMAGES_UNSUPPORTED_MESSAGE,
  LOGGED_OUT_MESSAGE,
  LOGOUT_UNSUPPORTED_MESSAGE,
  type AgentInfo,
} from "./agent-info.js";
import {
  extractSessionMetadata,
  parseSessionConfig,
  parseSingleConfigValue,
  type RawLoadSessionResponse,
  type RawNewSessionResponse,
} from "./session-config.js";
import { captureSessionSettings, restoreSessionSettings, type SessionSettingsClient } from "./session-settings.js";
import { isAuthError } from "./startup-errors.js";
import { normalizeTurnUsage } from "./usage.js";

export const FORK_UNSUPPORTED_MESSAGE = "This agy version can't fork sessions";
export const ADD_DIR_UNSUPPORTED_MESSAGE = "This agy version can't add folders to a session";

export const IN_FLIGHT_STATUSES: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  "thinking",
  "working",
  "waiting_approval",
]);

export interface ActiveTurnEntry {
  closed: boolean;
  finishOnClose: () => void;
  hidden?: boolean;
  cancelSent?: boolean;
  cancelled?: boolean;
  promptSent?: boolean;
  onCancel?: () => void;
  preempted?: boolean;
  released?: Promise<void>;
}

export async function preemptHiddenTurn(token: ActiveTurnEntry, cancel: () => Promise<void>): Promise<void> {
  token.preempted = true;
  if (!token.cancelSent) await cancel().catch(() => {});
  await token.released;
}

function isRequestCancelledError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32800) {
    return true;
  }
  return isRecord(error) && error.code === -32800;
}

export function storedDirectories(store: SessionStore, sessionId: SessionId): AbsolutePath[] {
  return (
    store.getSession(sessionId)?.additionalDirectories ??
    store.getSessionLocalMeta(sessionId)?.additionalDirectories ??
    []
  );
}

export async function loadSessionLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
  sessionId: SessionId;
  cwd: AbsolutePath;
  replay: "apply" | "suppress";
  additionalDirectories?: AbsolutePath[];
  mcpServers?: McpServer[];
  rehydratingSessions: Set<SessionId>;
  closedSessions: Set<SessionId>;
  onResponse?: (response: RawLoadSessionResponse) => void;
}): Promise<void> {
  const { conn, store, info, sessionId, cwd, replay, rehydratingSessions, closedSessions, onResponse } = args;
  const existingBefore = store.getSession(sessionId);
  const isExisting = existingBefore !== undefined;
  const suppressReplay = isExisting && replay === "suppress";
  const localMeta = store.getSessionLocalMeta(sessionId);
  const additionalDirectories =
    args.additionalDirectories ?? existingBefore?.additionalDirectories ?? localMeta?.additionalDirectories ?? [];

  if (suppressReplay) {
    rehydratingSessions.add(sessionId);
  } else if (!isExisting) {
    store.upsertSession({
      ...createSessionState(sessionId, cwd),
      additionalDirectories,
      ...(localMeta?.role ? { role: localMeta.role } : {}),
      ...(localMeta?.parentSessionId ? { parentSessionId: localMeta.parentSessionId } : {}),
    });
  } else {
    store.resetTranscript(sessionId);
  }
  store.beginLoad(sessionId);

  try {
    const response = await conn.agent.request<RawLoadSessionResponse>(methods.agent.session.load, {
      sessionId,
      cwd,
      mcpServers: args.mcpServers ?? [],
      ...(additionalDirectories.length > 0 && info.sessionCapabilities.additionalDirectories
        ? { additionalDirectories }
        : {}),
    });

    if (closedSessions.has(sessionId)) {
      return;
    }
    const current = store.getSession(sessionId) ?? existingBefore;
    if (!current) {
      return;
    }

    onResponse?.(response);
    const metadata = extractSessionMetadata(response, current);
    store.finishLoad(sessionId, metadata, { replayed: suppressReplay });
  } catch (error) {
    store.abortLoad(sessionId);
    if (!isExisting) {
      store.removeSession(sessionId);
    }
    throw error;
  } finally {
    rehydratingSessions.delete(sessionId);
  }
}

export async function reloadSessionLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  sessionId: SessionId;
  turnActive: boolean;
  closedSessions: Set<SessionId>;
  loadApply: (sessionId: SessionId, cwd: AbsolutePath) => Promise<void>;
}): Promise<void> {
  const { conn, store, sessionId, turnActive, closedSessions, loadApply } = args;
  const session = store.getSession(sessionId);
  if (!session) {
    throw new Error("No active session");
  }
  if (turnActive) {
    throw new Error("Wait for the turn to finish before /reload");
  }
  const savedSettings = captureSessionSettings(store, session);
  const snapshot = {
    entries: session.entries,
    activeTurn: session.activeTurn,
    taskSteps: session.taskSteps,
  };
  try {
    closedSessions.delete(sessionId);
    await loadApply(sessionId, session.cwd);
    if (!closedSessions.has(sessionId) && !conn.signal.aborted) {
      const settingsClient = createDirectSettingsClient({
        conn,
        store,
        isActive: (sid) => !closedSessions.has(sid) && !conn.signal.aborted,
      });
      await restoreSessionSettings(settingsClient, store, sessionId, savedSettings);
    }
  } catch (error) {
    if (!closedSessions.has(sessionId)) store.restoreTranscript(sessionId, snapshot);
    throw new Error(`${errorMessage(error)}. Try /reload again.`);
  }
}

export async function forkSessionLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
  sourceId: SessionId;
  turnActive: boolean;
  mcpServers?: McpServer[];
  loadApply: (newId: SessionId, cwd: AbsolutePath, additionalDirectories: AbsolutePath[]) => Promise<void>;
  onResponse?: (response: RawNewSessionResponse) => void;
}): Promise<SessionId> {
  const { conn, store, info, sourceId, turnActive, loadApply, onResponse } = args;
  if (!info.sessionCapabilities.fork) {
    throw new Error(FORK_UNSUPPORTED_MESSAGE);
  }
  const source = store.getSession(sourceId);
  if (!source) {
    throw new Error("No active session");
  }
  if (turnActive) {
    throw new Error("Wait for the turn to finish before /fork");
  }
  const savedSettings = captureSessionSettings(store, source);
  const dirs = info.sessionCapabilities.additionalDirectories ? storedDirectories(store, sourceId) : [];
  const response = await conn.agent.request<RawNewSessionResponse>(methods.agent.session.fork, {
    sessionId: sourceId,
    cwd: source.cwd,
    mcpServers: args.mcpServers ?? [],
    ...(info.sessionCapabilities.additionalDirectories ? { additionalDirectories: dirs } : {}),
  });
  onResponse?.(response);
  const newId = requireSessionId(response?.sessionId, "session/fork sessionId");
  try {
    await loadApply(newId, source.cwd, dirs);
  } catch (error) {
    try {
      await conn.agent.request(methods.agent.session.close, { sessionId: newId });
    } catch {}
    throw new Error(`Forked, but loading the copy failed: ${errorMessage(error)}`);
  }
  if (!conn.signal.aborted) {
    const settingsClient = createDirectSettingsClient({
      conn,
      store,
      isActive: () => !conn.signal.aborted,
    });
    await restoreSessionSettings(settingsClient, store, newId, savedSettings);
  }
  if (dirs.length > 0) {
    store.setSessionAdditionalDirectories(newId, dirs);
  }
  const sourceTitle = store.getSessionLocalMeta(sourceId)?.title?.trim() || source.title?.trim() || "Untitled session";
  store.setSessionLocalTitle(newId, `${sourceTitle} (fork)`);
  return newId;
}

export async function addDirectoryLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
  sessionId: SessionId;
  absPath: AbsolutePath;
  turnActive: boolean;
  withAttachment: (request: (servers: McpServer[]) => Promise<void>) => Promise<void>;
}): Promise<void> {
  const { conn, store, info, sessionId, absPath, turnActive } = args;
  if (!info.sessionCapabilities.resume || !info.sessionCapabilities.additionalDirectories) {
    throw new Error(ADD_DIR_UNSUPPORTED_MESSAGE);
  }
  const session = store.getSession(sessionId);
  if (!session) {
    throw new Error("No active session");
  }
  if (turnActive) {
    throw new Error("Wait for the turn to finish before /add-dir");
  }
  const current = storedDirectories(store, sessionId);
  if (current.includes(absPath)) {
    return;
  }
  const next = [...current, absPath];
  await args.withAttachment(async (mcpServers) => {
    await conn.agent.request(methods.agent.session.resume, {
      sessionId,
      cwd: session.cwd,
      mcpServers,
      additionalDirectories: next,
    });
  });

  store.setSessionAdditionalDirectories(sessionId, next);
}

export async function logoutLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
}): Promise<string> {
  const { conn, store, info } = args;
  if (!info.canLogout) {
    throw new Error(LOGOUT_UNSUPPORTED_MESSAGE);
  }
  await conn.agent.request(methods.agent.logout, {});
  store.markAllLoggedOut(LOGGED_OUT_MESSAGE);
  return LOGGED_OUT_MESSAGE;
}

export async function setConfigOptionLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  sessionId: SessionId;
  configId: string;
  value: string;
}): Promise<void> {
  const { conn, store, sessionId, configId, value } = args;
  const response = await conn.agent.request<SetSessionConfigOptionResponse | undefined>(
    methods.agent.session.setConfigOption,
    { sessionId, configId, value },
  );
  if (response && Array.isArray(response.configOptions)) {
    store.applyConfig(sessionId, parseSessionConfig(response.configOptions));
    return;
  }
  store.applyConfig(sessionId, parseSingleConfigValue(configId, value));
}

export async function sendPromptLifecycle(args: {
  conn: ClientConnection;
  isConnectionCurrent: () => boolean;
  store: SessionStore;
  activeTurns: Map<SessionId, ActiveTurnEntry>;
  cancelPermissions: (sessionId: SessionId) => void;
  sessionId: SessionId;
  text: string;
  attachments: PromptAttachments;
  imagePromptsSupported: boolean;
  checkpointService?: CheckpointService;
}): Promise<void> {
  const {
    conn,
    isConnectionCurrent,
    store,
    activeTurns,
    cancelPermissions,
    sessionId,
    text,
    attachments,
    imagePromptsSupported,
    checkpointService,
  } = args;
  const images = attachments.images ?? [];
  if (images.length > 0 && !imagePromptsSupported) {
    throw new Error(IMAGES_UNSUPPORTED_MESSAGE);
  }

  const checkpointAbort = new AbortController();
  let resolveClosed!: () => void;
  const closedByCloseSession = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let resolveCancelled!: () => void;
  const cancelledBeforeSend = new Promise<void>((resolve) => {
    resolveCancelled = resolve;
  });

  let markReleased!: () => void;
  const turnToken: ActiveTurnEntry = {
    closed: false,
    finishOnClose: () => {
      checkpointAbort.abort();
      resolveClosed();
    },
    onCancel: () => {
      checkpointAbort.abort();
      resolveCancelled();
    },
    released: new Promise<void>((resolve) => {
      markReleased = resolve;
    }),
    ...(attachments.internalKeepalive ? { hidden: true } : {}),
  };
  activeTurns.set(sessionId, turnToken);
  store.beginTurn(
    sessionId,
    attachments.displayText ?? text,
    attachments.internalKeepalive ? { hidden: true } : undefined,
  );

  const sessionSnapshot = store.getSession(sessionId);
  const sessionCwd = sessionSnapshot?.cwd;
  const turnId = sessionSnapshot?.activeTurn?.id ?? "";
  let captureHandle: CheckpointCaptureHandle | null = null;

  const checkPreemption = () => {
    if (turnToken.preempted) throw new Error("The keepalive was pre-empted by a prompt.");
  };
  const pingEnded = () => turnToken.hidden && !store.getSession(sessionId)?.activeTurn?.hidden;
  const textBlocks: ContentBlock[] = text.length > 0 || images.length === 0 ? [{ type: "text" as const, text }] : [];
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

  const releaseActiveTurn = (): void => {
    if (activeTurns.get(sessionId) === turnToken) {
      activeTurns.delete(sessionId);
    }
    markReleased();
  };

  const isStale = (): boolean => turnToken.closed || !isConnectionCurrent() || activeTurns.get(sessionId) !== turnToken;

  const recordEvidence = async (stopReason?: string): Promise<void> => {
    if (!captureHandle || !checkpointService || !sessionCwd) return;
    const toolCalls = store.getSession(sessionId)?.activeTurn?.toolCalls ?? [];
    const evidencePromise = checkpointService
      .recordPostTurnEvidence({
        handle: captureHandle,
        signal: checkpointAbort.signal,
        cwd: sessionCwd,
        toolCalls,
        ...(stopReason ? { stopReason } : {}),
      })
      .catch(() => {});
    await Promise.race([evidencePromise, closedByCloseSession]);
  };

  try {
    if (checkpointService && sessionCwd) {
      const waitPromise = checkpointService.waitForRestoreOnCheckout(sessionCwd, sessionSnapshot.additionalDirectories);
      const waitResult = await Promise.race([
        waitPromise.then(() => "ready" as const),
        closedByCloseSession.then(() => "closed" as const),
        cancelledBeforeSend.then(() => "cancelled" as const),
      ]);
      if (waitResult === "closed" || isStale()) {
        return;
      }
      if (waitResult === "cancelled" || turnToken.cancelled) {
        cancelPermissions(sessionId);
        releaseActiveTurn();
        store.completeTurn(sessionId, "cancelled");
        checkPreemption();
        return;
      }

      if (!attachments.internalKeepalive && checkpointService.isEnabled()) {
        const capturePromise = checkpointService
          .captureBeforeTurn({
            sessionId,
            turnId,
            cwd: sessionCwd,
            promptText: attachments.displayText ?? text,
            signal: checkpointAbort.signal,
          })
          .catch((error: unknown) => ({
            kind: "failed" as const,
            warning: `File checkpoint skipped: ${errorMessage(error)}`,
          }));
        const captureRace = await Promise.race([
          capturePromise.then((outcome) => ({ kind: "outcome" as const, outcome })),
          closedByCloseSession.then(() => ({ kind: "closed" as const })),
          cancelledBeforeSend.then(() => ({ kind: "cancelled" as const })),
        ]);
        if (captureRace.kind === "closed" || isStale()) {
          return;
        }
        if (captureRace.kind === "cancelled" || turnToken.cancelled) {
          cancelPermissions(sessionId);
          releaseActiveTurn();
          store.completeTurn(sessionId, "cancelled");
          return;
        }
        if (captureRace.outcome.kind === "captured") {
          captureHandle = captureRace.outcome.handle;
        } else if (captureRace.outcome.kind === "not-a-repo") {
          store.appendSystemMessage(sessionId, "File checkpoint skipped: folder is not a Git repository.");
        } else if (captureRace.outcome.kind === "failed") {
          store.appendSystemMessage(sessionId, captureRace.outcome.warning);
        }
      }
    }

    if (isStale()) {
      return;
    }
    if (turnToken.cancelled) {
      cancelPermissions(sessionId);
      releaseActiveTurn();
      store.completeTurn(sessionId, "cancelled");
      return;
    }

    turnToken.promptSent = true;
    const mappedPrompt = conn.agent
      .request<PromptResponse>(methods.agent.session.prompt, { sessionId, prompt })
      .then((response) => ({ kind: "response" as const, response }));
    // Prevent an unhandled rejection if closeSession wins the race and the transport later closes.
    mappedPrompt.catch(() => {});

    const result = await Promise.race([mappedPrompt, closedByCloseSession.then(() => ({ kind: "closed" as const }))]);

    if (result.kind === "closed" || turnToken.closed || !isConnectionCurrent()) {
      return;
    }
    if (pingEnded()) throw new Error("The Planner refresh was interrupted.");
    const responseRecord = isRecord(result.response) ? result.response : undefined;
    const stopReason = typeof responseRecord?.stopReason === "string" ? responseRecord.stopReason : undefined;
    const normalizedReason = normalizeStopReason(stopReason);
    if (normalizedReason === "cancelled" || normalizedReason === "error") {
      cancelPermissions(sessionId);
    }
    await recordEvidence(stopReason);
    if (turnToken.closed || !isConnectionCurrent()) {
      return;
    }
    // Clear activeTurns before completeTurn synchronously notifies store listeners (e.g. prompt queue).
    releaseActiveTurn();
    store.completeTurn(sessionId, stopReason, normalizeTurnUsage(responseRecord?.usage));
  } catch (error) {
    if (turnToken.closed || !isConnectionCurrent()) {
      return;
    }
    if (pingEnded()) throw error;
    if (isRequestCancelledError(error)) {
      cancelPermissions(sessionId);
      await recordEvidence("cancelled");
      if (turnToken.closed || !isConnectionCurrent()) {
        return;
      }
      releaseActiveTurn();
      store.completeTurn(sessionId, "cancelled");
      return;
    }
    if (turnToken.hidden && !isAuthError(error)) {
      cancelPermissions(sessionId);
      releaseActiveTurn();
      store.completeTurn(sessionId, "error");
      throw error;
    }
    cancelPermissions(sessionId);
    await recordEvidence("error");
    if (turnToken.closed || !isConnectionCurrent()) {
      return;
    }
    releaseActiveTurn();
    store.setSessionError(sessionId, errorMessage(error));
    throw error;
  } finally {
    releaseActiveTurn();
  }
  checkPreemption();
}

/**
 * Direct `session/set_model` + `session/set_config_option` runner bound to a
 * specific connection (bypasses `waitForSessionRecovery` so recovery/reload/fork
 * can restore settings without deadlocking).
 */
export function createDirectSettingsClient(args: {
  conn: ClientConnection;
  store: SessionStore;
  isActive: (sessionId: SessionId) => boolean;
}): SessionSettingsClient {
  const { conn, store, isActive } = args;
  return {
    setModel: async (sessionId, modelId) => {
      if (!isActive(sessionId)) return;
      await conn.agent.request("session/set_model", { sessionId, modelId });
      if (!isActive(sessionId)) return;
      store.applyConfig(sessionId, { modelId });
    },
    setConfigOption: async (sessionId, configId, value) => {
      if (!isActive(sessionId)) return;
      await setConfigOptionLifecycle({ conn, store, sessionId, configId, value });
    },
  };
}

export async function rehydrateSessionsLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  closedSessions: Set<SessionId>;
  sessionRecoveryPromises: Map<SessionId, Promise<void>>;
  sessionLoads: ReadonlyMap<SessionId, Promise<void>>;
  isRecoveryActive: () => boolean;
  loadSession: (session: SessionState) => Promise<void>;
  restoreOnError?: boolean;
}): Promise<void> {
  const {
    conn,
    store,
    closedSessions,
    sessionRecoveryPromises,
    sessionLoads,
    isRecoveryActive,
    loadSession,
    restoreOnError = false,
  } = args;
  const sessions = store.listSessions().filter((s) => !closedSessions.has(s.sessionId));
  const settingsClient = createDirectSettingsClient({
    conn,
    store,
    isActive: (sid) => isRecoveryActive() && !closedSessions.has(sid),
  });
  await Promise.allSettled(
    sessions.map((session) => {
      const perSession = (async () => {
        const pending = sessionLoads.get(session.sessionId);
        if (pending) await pending.catch(() => {});
        const current = store.getSession(session.sessionId);
        if (!current || !isRecoveryActive() || closedSessions.has(session.sessionId)) {
          return;
        }
        const savedSettings = captureSessionSettings(store, current);
        const snapshot = restoreOnError
          ? {
              entries: current.entries,
              activeTurn: current.activeTurn,
              taskSteps: current.taskSteps,
            }
          : null;
        try {
          await loadSession(current);
          if (isRecoveryActive() && !closedSessions.has(session.sessionId)) {
            await restoreSessionSettings(settingsClient, store, session.sessionId, savedSettings);
          }
        } catch (error) {
          if (!isRecoveryActive() || closedSessions.has(session.sessionId)) {
            return;
          }
          if (snapshot) {
            store.restoreTranscript(session.sessionId, snapshot);
          }
          store.setSessionError(session.sessionId, errorMessage(error));
        }
      })();
      sessionRecoveryPromises.set(session.sessionId, perSession);
      return perSession.finally(() => {
        if (sessionRecoveryPromises.get(session.sessionId) === perSession) {
          sessionRecoveryPromises.delete(session.sessionId);
        }
      });
    }),
  );
}

export function collectInFlightSessionIds(
  activeTurns: ReadonlyMap<SessionId, ActiveTurnEntry>,
  store: SessionStore,
): Set<SessionId> {
  const inFlight = new Set<SessionId>(activeTurns.keys());
  for (const session of store.listSessions()) {
    if (IN_FLIGHT_STATUSES.has(session.status)) {
      inFlight.add(session.sessionId);
    }
  }
  return inFlight;
}

export async function closeSessionLifecycle(args: {
  closeChildren: () => Promise<void>;
  sessionId: SessionId;
  store: SessionStore;
  activeTurns: Map<SessionId, ActiveTurnEntry>;
  closedSessions: Set<SessionId>;
  cancelPermissions: (sessionId: SessionId) => void;
  waitForTransportReady: () => Promise<void>;
  requireConnection: () => ClientConnection;
}): Promise<void> {
  const { sessionId, store, activeTurns, closedSessions, cancelPermissions, waitForTransportReady, requireConnection } =
    args;
  closedSessions.add(sessionId);
  const turnToken = activeTurns.get(sessionId);
  const existing = store.getSession(sessionId);
  const isActive = turnToken !== undefined || (existing !== undefined && IN_FLIGHT_STATUSES.has(existing.status));

  cancelPermissions(sessionId);
  if (turnToken) {
    turnToken.closed = true;
    turnToken.finishOnClose();
    activeTurns.delete(sessionId);
  }

  try {
    await args.closeChildren();
    await waitForTransportReady();
    const conn = requireConnection();
    if (isActive) {
      await conn.agent.notify(methods.agent.session.cancel, { sessionId });
    }
    await conn.agent.request(methods.agent.session.close, { sessionId });
  } finally {
    const afterClose = store.getSession(sessionId);
    if (afterClose && IN_FLIGHT_STATUSES.has(afterClose.status)) {
      store.completeTurn(sessionId, "cancelled");
    }
  }
}

export interface ListedSession {
  sessionId: SessionId;
  cwd: AbsolutePath;
  title?: string;
  updatedAt?: string;
}

export async function listAllSessions(conn: ClientConnection): Promise<ListedSession[]> {
  const collected: ListedSession[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (;;) {
    const response = await conn.agent.request<ListSessionsResponse>(
      methods.agent.session.list,
      cursor ? { cursor } : {},
    );
    for (const info of response.sessions) {
      const sessionId = parseSessionId(info?.sessionId);
      const cwd = parseAbsolutePath(info?.cwd);
      if (sessionId === null || cwd === null) {
        continue;
      }
      collected.push({
        sessionId,
        cwd,
        ...(typeof info.title === "string" ? { title: cleanTranscriptText(info.title, { scope: "prose" }) } : {}),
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
