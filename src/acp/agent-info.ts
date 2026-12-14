import { isRecord } from "../util/guards.js";
import { cleanTranscriptText } from "../util/terminal-text.js";

export function accountLabel(value: unknown): string {
  return typeof value === "string" ? cleanTranscriptText(value, { keepLayout: true }).replace(/\s+/g, " ").trim() : "";
}

export interface AgentInfo {
  version?: string;
  authMethods: Array<{ id: string; name: string }>;
  canLogout: boolean;
  sessionCapabilities: { fork: boolean; resume: boolean; additionalDirectories: boolean };
}

/** A capability is advertised when its key is present and neither null nor false. */
function advertised(record: unknown, key: string): boolean {
  if (!isRecord(record)) {
    return false;
  }
  const value = record[key];
  return value !== undefined && value !== null && value !== false;
}

/** Parse the `initialize` response into the facts the client gates features on. Never throws. */
export function parseInitializeResponse(raw: unknown): AgentInfo {
  const root = isRecord(raw) ? raw : {};
  const caps = isRecord(root.agentCapabilities) ? root.agentCapabilities : {};
  const info = isRecord(root.agentInfo) ? root.agentInfo : {};
  const authMethods: AgentInfo["authMethods"] = [];
  if (Array.isArray(root.authMethods)) {
    for (const method of root.authMethods) {
      if (isRecord(method) && typeof method.id === "string") {
        authMethods.push({
          id: method.id,
          name: typeof method.name === "string" ? method.name : method.id,
        });
      }
    }
  }
  return {
    ...(typeof info.version === "string" ? { version: info.version } : {}),
    authMethods,
    canLogout: advertised(caps.auth, "logout"),
    sessionCapabilities: {
      fork: advertised(caps.sessionCapabilities, "fork"),
      resume: advertised(caps.sessionCapabilities, "resume"),
      additionalDirectories: advertised(caps.sessionCapabilities, "additionalDirectories"),
    },
  };
}

export interface AccountTier {
  name: string;
  id?: string;
}

/**
 * Read `_meta.antigravity.tier` from a session response. The `initialize` response only
 * carries `tier: true`, so a tier counts only when it is an object with a string `name`.
 * `upgradeUri` is deliberately ignored: it is never stored or opened.
 */
export function parseAccountTier(meta: unknown): AccountTier | null {
  if (!isRecord(meta) || !isRecord(meta.antigravity)) {
    return null;
  }
  const tier = meta.antigravity.tier;
  if (!isRecord(tier) || typeof tier.name !== "string" || tier.name.trim() === "") {
    return null;
  }
  return { name: tier.name, ...(typeof tier.id === "string" ? { id: tier.id } : {}) };
}

export const LOGOUT_UNSUPPORTED_MESSAGE = "This agy version doesn't support logout over ACP";
export const LOGGED_OUT_MESSAGE = "Logged out of agy. Run agy to log in again, then restart sgy.";
/** Shown when the user tries to attach an image but agy did not advertise image prompts. */
export const IMAGES_UNSUPPORTED_MESSAGE = "Images aren't supported by this agy version";
