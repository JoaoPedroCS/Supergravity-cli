import { isRecord } from "../util/guards.js";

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
