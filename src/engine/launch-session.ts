import type { ListedSession } from "../acp/client.js";
import { filterSessionsByRoot, type LaunchFolders } from "../acp/workspace.js";
import type { SessionId, WorkspaceRoot } from "../domain/ids.js";
import type { LocalOpenSessionsStore, PersistedOpenSession } from "../store/local-open-sessions.js";
import { isResumeCandidate, resumeCandidates, filterResumeCandidates } from "../store/resume-candidates.js";
import type { SessionStore } from "../store/session-store.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { errorMessage } from "../util/guards.js";
import type { EngineBootstrapFlags, EngineClient } from "./bootstrap.js";
import {
  applySessionSettings,
  restoreSessionSettings,
  createSessionWithDefaults,
  type NewSessionDefaults,
} from "./new-session.js";

export interface PickerLaunch {
  filter: string;
  overrides: NewSessionDefaults;
  prompt?: string;
  error?: string;
}
export type StartupIntent = { sessionId: SessionId; prompt: string } | PickerLaunch;

export function selectResume(sessions: ListedSession[], store: SessionStore, query?: string, root?: WorkspaceRoot) {
  const meta = store.getAllLocalMeta();
  if (query && !isResumeCandidate(meta[query])) return;
  const exact = query && sessions.find((session) => session.sessionId === query);
  const candidates = exact ? [exact] : sessions;
  const scoped = root ? filterSessionsByRoot(candidates, root) : candidates;
  if (exact) return scoped[0];
  const rows = resumeCandidates(scoped, meta);
  if (query === undefined) return rows[0]?.session;
  if (!query.trim()) return;
  const prefix = rows.filter((row) => row.session.sessionId.startsWith(query));
  const matches = prefix.length ? prefix : filterResumeCandidates(rows, query);
  return matches.length === 1 ? matches[0]?.session : undefined;
}

function checkSettings(store: SessionStore, id: SessionId, options: NewSessionDefaults, warnings: string[]) {
  const session = store.getSession(id);
  if (options.effort && session?.thoughtLevel !== options.effort)
    warnings.push(`Effort ${options.effort} was not applied`);
  if (options.modeId && session?.modeId !== options.modeId) warnings.push(`Mode ${options.modeId} was not applied`);
  return warnings;
}

export async function loadResume(
  client: Pick<EngineClient, "loadSession" | "setModel" | "setConfigOption">,
  store: SessionStore,
  row: Pick<ListedSession, "sessionId" | "cwd">,
  root: WorkspaceRoot,
  persisted: readonly PersistedOpenSession[],
  overrides: NewSessionDefaults = {},
  signal?: AbortSignal,
  current: () => boolean = () => true,
) {
  const { sessionId } = row;
  const saved = filterSessionsByRoot(
    persisted.filter((item) => item.sessionId === sessionId),
    root,
  )[0];
  const settings = { ...saved, ...store.getSessionLocalMeta(sessionId) };
  await client.loadSession(sessionId, saved?.cwd ?? row.cwd);
  signal?.throwIfAborted();
  if (!current()) return [];
  if (!store.getSession(sessionId)) throw new Error("Session was closed");
  const warnings = await restoreSessionSettings(client, store, sessionId, settings, signal);
  signal?.throwIfAborted();
  if (!current() || !store.getSession(sessionId)) return warnings;
  warnings.push(...(await applySessionSettings(client, store, sessionId, overrides, { missingModel: "warn", signal })));
  signal?.throwIfAborted();
  return checkSettings(store, sessionId, overrides, warnings);
}

export async function launchSession(
  client: EngineClient,
  store: SessionStore,
  folders: LaunchFolders,
  open: LocalOpenSessionsStore,
  flags: EngineBootstrapFlags,
  defaults: NewSessionDefaults,
  signal: AbortSignal,
): Promise<{ sessionId?: SessionId; warnings: string[]; startup?: StartupIntent }> {
  const overrides = {
    ...(flags.modelId ? { modelId: flags.modelId } : {}),
    ...(flags.modeId ? { modeId: flags.modeId } : {}),
    ...(flags.effort ? { effort: flags.effort } : {}),
  };
  const ready = (sessionId: SessionId, warnings: string[]) => ({
    sessionId,
    warnings: warnings.map((message) => stripTerminalControls(message)),
    ...(flags.prompt ? { startup: { sessionId, prompt: flags.prompt } } : {}),
  });
  if (!flags.continue && flags.resume === undefined) {
    const { sessionId, warnings } = await createSessionWithDefaults(
      client,
      store,
      folders.sessionFolder,
      { ...defaults, ...overrides },
      { signal },
    );
    return ready(sessionId, checkSettings(store, sessionId, overrides, warnings));
  }
  const startup: PickerLaunch = {
    filter: flags.resume ?? "",
    overrides,
    ...(flags.prompt ? { prompt: flags.prompt } : {}),
  };
  if (flags.resume !== "") {
    try {
      const rows = await client.listSessions();
      signal.throwIfAborted();
      const row = selectResume(rows, store, flags.resume, folders.projectRoot);
      if (row)
        return ready(
          row.sessionId,
          await loadResume(
            client,
            store,
            row,
            folders.projectRoot,
            open.getForWorkspace(folders.projectRoot),
            overrides,
            signal,
          ),
        );
    } catch (error) {
      signal.throwIfAborted();
      startup.error = errorMessage(error);
    }
  }
  return { startup, warnings: [] };
}
