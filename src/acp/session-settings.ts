import type { SessionId } from "../domain/ids.js";
import { baseModelId, isOrchestratorModel } from "../domain/models.js";
import type { SessionSettings } from "../store/local-session-meta.js";
import type { SessionStore } from "../store/session-store.js";
import type { SessionState } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";

export interface NewSessionDefaults {
  modelId?: string;
  effort?: string;
  modeId?: string;
  role?: "planner" | null;
}

export interface SessionSettingsClient {
  setModel(sessionId: SessionId, modelId: string): Promise<void>;
  setConfigOption(sessionId: SessionId, configId: string, value: string): Promise<void>;
}

function levelsFor(session: SessionState, modelId: string): string[] | null {
  const map = session.modelThoughtLevels;
  if (!map) {
    return null;
  }
  return map[modelId] ?? map[baseModelId(modelId)] ?? null;
}

export function captureSessionSettings(
  store: Pick<SessionStore, "getSessionLocalMeta">,
  session: SessionState,
): SessionSettings {
  if (session.modelId) {
    return {
      modelId: session.modelId,
      ...(session.thoughtLevel ? { thoughtLevel: session.thoughtLevel } : {}),
      ...(session.modeId ? { modeId: session.modeId } : {}),
    };
  }
  const saved = store.getSessionLocalMeta(session.sessionId);
  return {
    ...(saved?.modelId ? { modelId: saved.modelId } : {}),
    ...(saved?.thoughtLevel ? { thoughtLevel: saved.thoughtLevel } : {}),
    ...(saved?.modeId ? { modeId: saved.modeId } : {}),
  };
}

export async function applySessionSettings(
  client: SessionSettingsClient,
  store: Pick<SessionStore, "getSession">,
  sessionId: SessionId,
  defaults: NewSessionDefaults,
  opts: { missingModel: "warn" | "skip"; signal?: AbortSignal },
): Promise<string[]> {
  const warnings: string[] = [];
  if (opts.signal?.aborted) {
    return warnings;
  }
  const created = store.getSession(sessionId);
  const targetModel = defaults.modelId ?? created?.modelId;
  let modelOk = true;
  let modelChanged = false;

  if (defaults.modelId && defaults.modelId !== created?.modelId) {
    const targetBase = baseModelId(defaults.modelId);
    const hasModelCatalog = created !== undefined && created.availableModels.length > 0;
    if (
      hasModelCatalog &&
      !created.availableModels.some((m) => m.modelId === defaults.modelId || baseModelId(m.modelId) === targetBase)
    ) {
      if (opts.missingModel === "warn") {
        warnings.push(`Default model ${defaults.modelId} isn't available in this session`);
      }
      modelOk = false;
    } else {
      try {
        await client.setModel(sessionId, defaults.modelId);
        modelChanged = true;
      } catch (error) {
        warnings.push(`Failed to apply default model: ${errorMessage(error)}`);
        modelOk = false;
      }
    }
  }

  if (opts.signal?.aborted) {
    return warnings;
  }
  const latest = store.getSession(sessionId) ?? created;
  const applyEffort = async (): Promise<string | undefined> => {
    if (opts.signal?.aborted || !modelOk || !defaults.effort || !targetModel || isOrchestratorModel(targetModel)) {
      return;
    }
    const levels = latest ? levelsFor(latest, targetModel) : null;
    const hasThoughtCatalog = levels !== null || (latest !== undefined && latest.availableThoughtLevels.length > 0);
    const listed = !hasThoughtCatalog
      ? true
      : (levels?.includes(defaults.effort) ??
        latest?.availableThoughtLevels.some((l) => l.value === defaults.effort) ??
        false);
    if (!listed || (!modelChanged && defaults.effort === latest?.thoughtLevel)) {
      return;
    }
    try {
      await client.setConfigOption(sessionId, "thought_level", defaults.effort);
    } catch (error) {
      return `Failed to apply default effort: ${errorMessage(error)}`;
    }
  };
  const applyMode = async (): Promise<string | undefined> => {
    const hasModeCatalog = latest !== undefined && latest.availableModes.length > 0;
    if (
      opts.signal?.aborted ||
      !defaults.modeId ||
      defaults.modeId === latest?.modeId ||
      (hasModeCatalog && !latest.availableModes.some((m) => m.id === defaults.modeId))
    ) {
      return;
    }
    try {
      await client.setConfigOption(sessionId, "mode", defaults.modeId);
    } catch (error) {
      return `Failed to apply default mode: ${errorMessage(error)}`;
    }
  };
  const [effortWarning, modeWarning] = await Promise.all([applyEffort(), applyMode()]);
  if (effortWarning) {
    warnings.push(effortWarning);
  }
  if (modeWarning) {
    warnings.push(modeWarning);
  }
  return warnings;
}

export function restoreSessionSettings(
  client: SessionSettingsClient,
  store: Pick<SessionStore, "getSession">,
  sessionId: SessionId,
  saved: SessionSettings | undefined,
  signal?: AbortSignal,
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
    { missingModel: "skip", signal },
  );
}
