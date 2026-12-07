import type { ClientConnection, ListSessionsResponse } from "@agentclientprotocol/sdk/unstable";
import { methods } from "@agentclientprotocol/sdk/unstable";
import type { SessionStore } from "../store/session-store.js";
import { errorMessage } from "../util/guards.js";
import { LOGGED_OUT_MESSAGE, LOGOUT_UNSUPPORTED_MESSAGE, type AgentInfo } from "./agent-info.js";
import type { RawNewSessionResponse } from "./session-config.js";

export const FORK_UNSUPPORTED_MESSAGE = "This agy version can't fork sessions";
export const ADD_DIR_UNSUPPORTED_MESSAGE = "This agy version can't add folders to a session";

/** Folders for a session: its live state first, then `sessions.json`, else none. */
export function storedDirectories(store: SessionStore, sessionId: string): string[] {
  return (
    store.getSession(sessionId)?.additionalDirectories ??
    store.getSessionLocalMeta(sessionId)?.additionalDirectories ??
    []
  );
}

/**
 * `session/fork`: copy `sourceId` into a new agy session, title it `<source> (fork)` and
 * fill its transcript through `loadApply` (a `session/load` that applies the replay).
 * The source session is never touched.
 */
export async function forkSessionLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
  sourceId: string;
  turnActive: boolean;
  loadApply: (newId: string, cwd: string) => Promise<void>;
  onResponse?: (response: RawNewSessionResponse) => void;
}): Promise<string> {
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
  const dirs = info.sessionCapabilities.additionalDirectories
    ? storedDirectories(store, sourceId)
    : [];
  const response = await conn.agent.request<RawNewSessionResponse>(methods.agent.session.fork, {
    sessionId: sourceId,
    cwd: source.cwd,
    mcpServers: [],
    ...(info.sessionCapabilities.additionalDirectories ? { additionalDirectories: dirs } : {}),
  });
  onResponse?.(response);
  const newId = response.sessionId;
  if (dirs.length > 0) {
    store.setSessionAdditionalDirectories(newId, dirs);
  }
  const sourceTitle =
    store.getSessionLocalMeta(sourceId)?.title?.trim() || source.title?.trim() || "Untitled session";
  store.setSessionLocalTitle(newId, `${sourceTitle} (fork)`);
  try {
    await loadApply(newId, source.cwd);
  } catch (error) {
    try {
      await conn.agent.request(methods.agent.session.close, { sessionId: newId });
    } catch {
      // Best-effort cleanup of the failed fork; never touch agy disk history.
    }
    throw new Error(`Forked, but loading the copy failed: ${errorMessage(error)}`);
  }
  return newId;
}

/**
 * `session/resume` with the full folder list on the same session (replays no history).
 * State and `sessions.json` change only after agy accepts it.
 */
export async function addDirectoryLifecycle(args: {
  conn: ClientConnection;
  store: SessionStore;
  info: AgentInfo;
  sessionId: string;
  absPath: string;
  turnActive: boolean;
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
  await conn.agent.request(methods.agent.session.resume, {
    sessionId,
    cwd: session.cwd,
    mcpServers: [],
    additionalDirectories: next,
  });
  store.setSessionAdditionalDirectories(sessionId, next);
}

/**
 * ACP `logout` (only when agy advertised `auth.logout`), then every session is marked
 * `error` with the re-login instructions. Sends no prompt and touches no agy state files.
 */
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

export interface ListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

/** Page through `session/list` (cursor loop guarded against repeats). */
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
