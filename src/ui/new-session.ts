import type { SessionStore } from "../store/session-store.js";
import type { SessionState } from "../types/acp.js";
import type {
  SessionLocalMeta,
  SessionSettings,
} from "../store/local-session-meta.js";
import type { LocalConfig } from "../store/local-config.js";
import {
  applySessionSettings,
  restoreSessionSettings,
  type NewSessionDefaults,
} from "../acp/session-settings.js";
import type { AcpClientLike } from "./App.js";

export { applySessionSettings, restoreSessionSettings, type NewSessionDefaults };

export interface CreatedSession {
  sessionId: string;
  warnings: string[];
}

/**
 * What a new session will start with, for the Agents draft bar: the saved default
 * when agy still offers it, else what agy gave its first new session (`baseline`),
 * else the catalog's current value. Never the current session's own choice.
 */
export function resolveNewSessionPreview(
  defaults: NewSessionDefaults,
  baseline: SessionSettings | null,
  catalog: SessionState | null,
): { modelId: string; effort?: string; modeId: string } {
  const modelId =
    (defaults.modelId &&
    catalog?.availableModels.some((m) => m.modelId === defaults.modelId)
      ? defaults.modelId
      : undefined) ??
    baseline?.modelId ??
    catalog?.modelId ??
    "";
  const effort = defaults.effort ?? baseline?.thoughtLevel;
  const modeId =
    (defaults.modeId && catalog?.availableModes.some((m) => m.id === defaults.modeId)
      ? defaults.modeId
      : undefined) ??
    baseline?.modeId ??
    "default";
  return { modelId, ...(effort ? { effort } : {}), modeId };
}

/** The `NewSessionDefaults` saved in `config.json` (unset keys omitted). */
export function newSessionDefaultsFromConfig(
  config: Pick<
    LocalConfig,
    "defaultModel" | "defaultEffort" | "defaultRole" | "defaultMode" | "orchestrator"
  >,
): NewSessionDefaults {
  const planner = config.orchestrator?.enabled ? config.orchestrator.planner : undefined;
  const modelId = config.defaultModel ?? planner?.model;
  const effort = config.defaultEffort ?? planner?.effort;
  const role =
    config.defaultRole === "planner" && config.orchestrator?.enabled ? "planner" : undefined;
  return {
    ...(modelId ? { modelId } : {}),
    ...(effort ? { effort } : {}),
    ...(role ? { role } : {}),
    ...(config.defaultMode ? { modeId: config.defaultMode } : {}),
  };
}

/**
 * Create a session, then apply the optional defaults via `session/set_model` and
 * `session/set_config_option` only (no prompt text). Failures to apply defaults
 * become warnings; the new session id is still returned.
 */
export async function createSessionWithDefaults(
  client: Pick<AcpClientLike, "createSession" | "setModel" | "setConfigOption">,
  store: Pick<SessionStore, "getSession">,
  cwd: string,
  defaults: NewSessionDefaults | null,
): Promise<CreatedSession> {
  const role = defaults?.role === "planner" ? "planner" : null;
  const sessionId = await client.createSession(cwd, { role });
  if (!defaults) {
    return { sessionId, warnings: [] };
  }
  const warnings = await applySessionSettings(client, store, sessionId, defaults, {
    missingModel: "warn",
  });
  return { sessionId, warnings };
}

/**
 * Replace `current` with a fresh underlying session in place, carrying over
 * its cwd, model/effort/mode, and local metadata while closing and removing
 * the old session without deleting disk history.
 */
export async function resetCurrentSessionInPlace(
  client: AcpClientLike,
  store: SessionStore,
  current: SessionState,
  onOldSessionRemoved?: (sessionId: string) => void,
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

/**
 * Create a session with the defaults, make it the active session and report the
 * first defaults warning (if any) through `onWarning`. Rejects when the session
 * itself can't be created.
 */
export async function createAndActivateSession(
  client: Pick<AcpClientLike, "createSession" | "setModel" | "setConfigOption">,
  store: Pick<SessionStore, "getSession" | "setActiveSession">,
  cwd: string,
  defaults: NewSessionDefaults | null,
  onWarning: (message: string) => void,
): Promise<string> {
  const { sessionId, warnings } = await createSessionWithDefaults(
    client,
    store,
    cwd,
    defaults,
  );
  store.setActiveSession(sessionId);
  if (warnings.length > 0) {
    onWarning(warnings.join(" · "));
  }
  return sessionId;
}

/**
 * The session whose model catalog describes a new session: the active one, else
 * the first with models, else any session. Shared by the Agents draft bar and its theme.
 */
export function pickCatalogSession(
  store: Pick<SessionStore, "getSession" | "listSessions">,
  activeSessionId: string | null,
): { source: SessionState | null; fallback: SessionState | null } {
  const active = activeSessionId ? (store.getSession(activeSessionId) ?? null) : null;
  const sessions = store.listSessions();
  const source =
    (active && active.availableModels.length > 0 ? active : null) ??
    sessions.find((s) => s.availableModels.length > 0) ??
    null;
  return { source, fallback: source ?? sessions[0] ?? null };
}

/** Session snapshot for `ModelPicker` that shows the current defaults as selected. */
export function buildDefaultsTemplateSession(
  source: SessionState,
  defaults: NewSessionDefaults | null,
): SessionState {
  const modelId =
    defaults?.modelId &&
    source.availableModels.some((m) => m.modelId === defaults.modelId)
      ? defaults.modelId
      : source.modelId;
  const { role: _sourceRole, parentSessionId: _sourceParent, ...rest } = source;
  return {
    ...rest,
    modelId,
    thoughtLevel: defaults?.effort ?? source.thoughtLevel,
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
  };
}
