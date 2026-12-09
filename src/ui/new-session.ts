import type { SessionStore } from "../store/session-store.js";
import type { SessionState } from "../types/acp.js";
import { baseModelId, isOrchestratorModel } from "../domain/models.js";
import type {
  SessionLocalMeta,
  SessionSettings,
} from "../store/local-session-meta.js";
import type { LocalConfig } from "../store/local-config.js";
import { errorMessage } from "../util/guards.js";
import type { AcpClientLike } from "./App.js";

/** Model/effort/mode applied to a session (saved defaults or a restore target). */
export interface NewSessionDefaults {
  modelId?: string;
  effort?: string;
  modeId?: string;
}

export interface CreatedSession {
  sessionId: string;
  warnings: string[];
}

function levelsFor(session: SessionState, modelId: string): string[] | null {
  const map = session.modelThoughtLevels;
  if (!map) {
    return null;
  }
  return map[modelId] ?? map[baseModelId(modelId)] ?? null;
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
  config: Pick<LocalConfig, "defaultModel" | "defaultEffort" | "defaultMode">,
): NewSessionDefaults {
  return {
    ...(config.defaultModel ? { modelId: config.defaultModel } : {}),
    ...(config.defaultEffort ? { effort: config.defaultEffort } : {}),
    ...(config.defaultMode ? { modeId: config.defaultMode } : {}),
  };
}

/**
 * Apply model, then effort, then mode to an existing session through
 * `session/set_model` and `session/set_config_option` only. A model agy no longer
 * offers is a warning (`"warn"`) or silently ignored (`"skip"`); a mode agy doesn't
 * list is always ignored silently. Returns the warnings.
 */
export async function applySessionSettings(
  client: Pick<AcpClientLike, "setModel" | "setConfigOption">,
  store: Pick<SessionStore, "getSession">,
  sessionId: string,
  defaults: NewSessionDefaults,
  opts: { missingModel: "warn" | "skip" },
): Promise<string[]> {
  const warnings: string[] = [];
  const created = store.getSession(sessionId);
  const targetModel = defaults.modelId ?? created?.modelId;
  let modelOk = true;

  if (defaults.modelId && defaults.modelId !== created?.modelId) {
    if (
      created &&
      !created.availableModels.some((m) => m.modelId === defaults.modelId)
    ) {
      if (opts.missingModel === "warn") {
        warnings.push(
          `Default model ${defaults.modelId} isn't available in this session`,
        );
      }
      modelOk = false;
    } else {
      try {
        await client.setModel(sessionId, defaults.modelId);
      } catch (error) {
        warnings.push(`Failed to apply default model: ${errorMessage(error)}`);
        modelOk = false;
      }
    }
  }

  const latest = store.getSession(sessionId) ?? created;
  const applyEffort = async (): Promise<string | undefined> => {
    if (
      !modelOk ||
      !defaults.effort ||
      !targetModel ||
      isOrchestratorModel(targetModel)
    ) {
      return;
    }
    const levels = latest ? levelsFor(latest, targetModel) : null;
    const listed =
      levels?.includes(defaults.effort) ??
      latest?.availableThoughtLevels.some((l) => l.value === defaults.effort) ??
      false;
    if (!listed || defaults.effort === latest?.thoughtLevel) {
      return;
    }
    try {
      await client.setConfigOption(sessionId, "thought_level", defaults.effort);
    } catch (error) {
      return `Failed to apply default effort: ${errorMessage(error)}`;
    }
  };
  const applyMode = async (): Promise<string | undefined> => {
    if (
      !defaults.modeId ||
      defaults.modeId === latest?.modeId ||
      !latest?.availableModes.some((m) => m.id === defaults.modeId)
    ) {
      return;
    }
    try {
      await client.setConfigOption(sessionId, "mode", defaults.modeId);
    } catch (error) {
      return `Failed to apply default mode: ${errorMessage(error)}`;
    }
  };
  const [effortWarning, modeWarning] = await Promise.all([
    applyEffort(),
    applyMode(),
  ]);
  if (effortWarning) {
    warnings.push(effortWarning);
  }
  if (modeWarning) {
    warnings.push(modeWarning);
  }
  return warnings;
}

/**
 * After a resume, put back the model, effort and mode the session last ran with.
 * A model agy no longer offers is skipped silently.
 */
export function restoreSessionSettings(
  client: Pick<AcpClientLike, "setModel" | "setConfigOption">,
  store: Pick<SessionStore, "getSession">,
  sessionId: string,
  saved: SessionSettings | undefined,
): Promise<string[]> {
  if (!saved) {
    return Promise.resolve([]);
  }
  return applySessionSettings(
    client,
    store,
    sessionId,
    {
      ...(saved.modelId ? { modelId: saved.modelId } : {}),
      ...(saved.thoughtLevel ? { effort: saved.thoughtLevel } : {}),
      ...(saved.modeId ? { modeId: saved.modeId } : {}),
    },
    { missingModel: "skip" },
  );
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
  const sessionId = await client.createSession(cwd);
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
): Promise<CreatedSession> {
  const oldMeta = store.getSessionLocalMeta(current.sessionId);
  const created = await createSessionWithDefaults(client, store, current.cwd, {
    modelId: current.modelId,
    effort: current.thoughtLevel,
    modeId: current.modeId,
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
  store.setActiveSession(created.sessionId);
  await client.closeSession(current.sessionId).catch(() => {});
  store.removeSession(current.sessionId);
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
  if (warnings[0]) {
    onWarning(warnings[0]);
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
  return {
    ...source,
    modelId,
    thoughtLevel: defaults?.effort ?? source.thoughtLevel,
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
  };
}

/** `agy default`, or `<model name> · <effort>` (`· preset` for Orchestrator). */
export function formatDefaultsLabel(
  template: SessionState | null,
  defaults: NewSessionDefaults | null,
): string {
  if (!defaults || (!defaults.modelId && !defaults.effort)) {
    return "agy default";
  }
  const modelId = defaults.modelId ?? template?.modelId;
  const name =
    template?.availableModels.find((m) => m.modelId === modelId)?.name ??
    modelId ??
    "agy default";
  if (modelId && isOrchestratorModel(modelId)) {
    return `${name} · preset`;
  }
  return defaults.effort ? `${name} · ${defaults.effort}` : name;
}
