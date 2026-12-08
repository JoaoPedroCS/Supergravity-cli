import type { SessionStore } from "../store/session-store.js";
import type { SessionState } from "../types/acp.js";
import { baseModelId, isOrchestratorModel } from "../domain/models.js";
import { errorMessage } from "../util/guards.js";
import type { AcpClientLike } from "./App.js";

/** In-memory model/effort defaults applied to sessions created from the TUI. */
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
  const warnings: string[] = [];
  if (!defaults) {
    return { sessionId, warnings };
  }
  const created = store.getSession(sessionId);
  const targetModel = defaults.modelId ?? created?.modelId;
  let modelOk = true;

  if (defaults.modelId && defaults.modelId !== created?.modelId) {
    if (
      created &&
      !created.availableModels.some((m) => m.modelId === defaults.modelId)
    ) {
      warnings.push(
        `Default model ${defaults.modelId} isn't available in this session`,
      );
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

  if (
    modelOk &&
    defaults.effort &&
    targetModel &&
    !isOrchestratorModel(targetModel)
  ) {
    const latest = store.getSession(sessionId) ?? created;
    const levels = latest ? levelsFor(latest, targetModel) : null;
    const listed =
      levels?.includes(defaults.effort) ??
      latest?.availableThoughtLevels.some((l) => l.value === defaults.effort) ??
      false;
    if (listed && defaults.effort !== latest?.thoughtLevel) {
      try {
        await client.setConfigOption(sessionId, "thought_level", defaults.effort);
      } catch (error) {
        warnings.push(
          `Failed to apply default effort: ${errorMessage(error)}`,
        );
      }
    }
  }

  if (defaults.modeId) {
    const latest = store.getSession(sessionId) ?? created;
    if (defaults.modeId !== latest?.modeId) {
      try {
        await client.setConfigOption(sessionId, "mode", defaults.modeId);
      } catch (error) {
        warnings.push(`Failed to apply default mode: ${errorMessage(error)}`);
      }
    }
  }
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
  if (oldMeta?.title) {
    store.setSessionLocalTitle(created.sessionId, oldMeta.title);
  }
  if (oldMeta?.color) {
    store.setSessionLocalColor(created.sessionId, oldMeta.color);
  }
  const dirs = oldMeta?.additionalDirectories ?? current.additionalDirectories;
  if (dirs && dirs.length > 0) {
    store.setSessionAdditionalDirectories(created.sessionId, dirs);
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
