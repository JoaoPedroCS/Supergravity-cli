import type { SessionId } from "../domain/ids.js";
import type { SessionStore } from "../store/session-store.js";
import type { SessionState } from "../types/acp.js";
import type { SessionLocalMeta, SessionSettings } from "../store/local-session-meta.js";
import {
  applySessionSettings,
  createAndActivateSession,
  createSessionWithDefaults,
  formatSessionWarnings,
  newSessionDefaultsFromConfig,
  restoreSessionSettings,
  type CreatedSession,
  type NewSessionClient,
  type NewSessionDefaults,
  type SessionSettingsClient,
} from "../engine/new-session.js";
import type { AcpClientLike } from "./App.js";

export {
  applySessionSettings,
  createAndActivateSession,
  createSessionWithDefaults,
  formatSessionWarnings,
  newSessionDefaultsFromConfig,
  restoreSessionSettings,
  type CreatedSession,
  type NewSessionClient,
  type NewSessionDefaults,
  type SessionSettingsClient,
};

export function resolveNewSessionPreview(
  defaults: NewSessionDefaults,
  baseline: SessionSettings | null,
  catalog: SessionState | null,
): { modelId: string; effort?: string; modeId: string } {
  const modelId =
    (defaults.modelId && catalog?.availableModels.some((m) => m.modelId === defaults.modelId)
      ? defaults.modelId
      : undefined) ??
    baseline?.modelId ??
    catalog?.modelId ??
    "";
  const effort = defaults.effort ?? baseline?.thoughtLevel;
  const modeId =
    (defaults.modeId && catalog?.availableModes.some((m) => m.id === defaults.modeId) ? defaults.modeId : undefined) ??
    baseline?.modeId ??
    "default";
  return { modelId, ...(effort ? { effort } : {}), modeId };
}

export async function resetCurrentSessionInPlace(
  client: AcpClientLike,
  store: SessionStore,
  current: SessionState,
  onOldSessionRemoved?: (sessionId: SessionId) => void,
): Promise<CreatedSession> {
  const oldMeta = store.getSessionLocalMeta(current.sessionId);
  const created = await createSessionWithDefaults(client, store, current.cwd, {
    modelId: current.modelId,
    effort: current.thoughtLevel,
    modeId: current.modeId,
    role: current.role === "planner" ? "planner" : null,
  });
  const dirs = oldMeta?.additionalDirectories ?? current.additionalDirectories;
  const metaPatch: Partial<SessionLocalMeta> = {
    ...(oldMeta?.title ? { title: oldMeta.title } : {}),
    ...(oldMeta?.color ? { color: oldMeta.color } : {}),
    ...(dirs && dirs.length > 0 ? { additionalDirectories: dirs } : {}),
  };
  if (Object.keys(metaPatch).length > 0) {
    store.setSessionMetaBatch(created.sessionId, metaPatch);
  }
  const createdSession = store.getSession(created.sessionId);
  const desiredParent = current.role === "builder" ? current.parentSessionId : undefined;
  if (
    createdSession?.role !== current.role ||
    (current.role === "builder" && createdSession?.parentSessionId !== desiredParent)
  ) {
    store.setSessionRole(created.sessionId, current.role, desiredParent);
  }
  store.setActiveSession(created.sessionId);
  const closing = client.closeSession(current.sessionId).catch(() => {});
  store.removeSession(current.sessionId);
  onOldSessionRemoved?.(current.sessionId);
  await closing;
  return created;
}

export function pickCatalogSession(
  store: Pick<SessionStore, "getSession" | "listSessions">,
  activeSessionId: SessionId | null,
  sessions: readonly SessionState[] = store.listSessions(),
): { source: SessionState | null; fallback: SessionState | null } {
  const active = activeSessionId ? (store.getSession(activeSessionId) ?? null) : null;
  const source =
    (active && active.availableModels.length > 0 ? active : null) ??
    sessions.find((s) => s.availableModels.length > 0) ??
    null;
  return { source, fallback: source ?? sessions[0] ?? null };
}

export type DefaultsTemplateSession = Pick<
  SessionState,
  | "sessionId"
  | "modelId"
  | "thoughtLevel"
  | "availableModels"
  | "availableModes"
  | "availableThoughtLevels"
  | "modelThoughtLevels"
  | "role"
>;

export function buildDefaultsTemplateSession(
  source: DefaultsTemplateSession,
  defaults: NewSessionDefaults | null,
): DefaultsTemplateSession {
  const modelId =
    defaults?.modelId && source.availableModels.some((m) => m.modelId === defaults.modelId)
      ? defaults.modelId
      : source.modelId;
  return {
    sessionId: source.sessionId,
    availableModels: source.availableModels,
    availableModes: source.availableModes,
    availableThoughtLevels: source.availableThoughtLevels,
    modelThoughtLevels: source.modelThoughtLevels,
    role: undefined,
    modelId,
    thoughtLevel: defaults?.effort ?? source.thoughtLevel,
  };
}
