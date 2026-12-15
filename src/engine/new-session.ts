import {
  applySessionSettings,
  restoreSessionSettings,
  type NewSessionDefaults,
  type SessionSettingsClient,
} from "../acp/session-settings.js";
import type { LocalConfig } from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";

export { applySessionSettings, restoreSessionSettings, type NewSessionDefaults, type SessionSettingsClient };

/** Minimal ACP client surface needed to create a session and apply saved defaults. */
export interface NewSessionClient extends SessionSettingsClient {
  createSession(cwd: string, options?: { role?: "planner" | null }): Promise<string>;
}

export interface CreatedSession {
  sessionId: string;
  warnings: string[];
}

/** Combine session-default warnings into a single display line, or `undefined` when empty. */
export function formatSessionWarnings(warnings: readonly string[]): string | undefined {
  return warnings.length > 0 ? warnings.join(" · ") : undefined;
}

/** The `NewSessionDefaults` saved in `config.json` (unset keys omitted). */
export function newSessionDefaultsFromConfig(
  config: Pick<LocalConfig, "defaultModel" | "defaultEffort" | "defaultRole" | "defaultMode" | "orchestrator">,
): NewSessionDefaults {
  const planner = config.orchestrator?.enabled ? config.orchestrator.planner : undefined;
  const modelId = config.defaultModel ?? planner?.model;
  const effort = config.defaultEffort ?? planner?.effort;
  const role = config.defaultRole === "planner" && config.orchestrator?.enabled ? "planner" : undefined;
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
  client: NewSessionClient,
  store: Pick<SessionStore, "getSession">,
  cwd: string,
  defaults: NewSessionDefaults | null,
  options?: { signal?: AbortSignal },
): Promise<CreatedSession> {
  const signal = options?.signal;
  const throwIfAborted = (): void => {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    const error = new Error(typeof signal.reason === "string" ? signal.reason : "Session creation aborted");
    error.name = "AbortError";
    throw error;
  };
  throwIfAborted();
  const role = defaults?.role === "planner" ? "planner" : null;
  const sessionId = await client.createSession(cwd, { role });
  throwIfAborted();
  if (!defaults) {
    return { sessionId, warnings: [] };
  }
  const warnings = await applySessionSettings(client, store, sessionId, defaults, {
    missingModel: "warn",
    ...(signal ? { signal } : {}),
  });
  throwIfAborted();
  return { sessionId, warnings };
}

/**
 * Create a session with the defaults, make it the active session and report the
 * defaults warnings (if any) through `onWarning`. Rejects when the session
 * itself can't be created.
 */
export async function createAndActivateSession(
  client: NewSessionClient,
  store: Pick<SessionStore, "getSession" | "setActiveSession">,
  cwd: string,
  defaults: NewSessionDefaults | null,
  onWarning?: (message: string) => void,
): Promise<string> {
  const { sessionId, warnings } = await createSessionWithDefaults(client, store, cwd, defaults);
  store.setActiveSession(sessionId);
  const warning = formatSessionWarnings(warnings);
  if (warning) {
    onWarning?.(warning);
  }
  return sessionId;
}
