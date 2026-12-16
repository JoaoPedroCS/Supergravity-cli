import path from "node:path";

declare const SESSION_ID_BRAND: unique symbol;
declare const SESSION_ROLE_BRAND: unique symbol;
declare const TASK_ID_BRAND: unique symbol;
declare const SLOT_ID_BRAND: unique symbol;
declare const ABSOLUTE_PATH_BRAND: unique symbol;
declare const WORKSPACE_ROOT_BRAND: unique symbol;

export type SessionId = string & { readonly [SESSION_ID_BRAND]: true };
export type PlannerSessionId = SessionId & { readonly [SESSION_ROLE_BRAND]: "planner" };
export type BuilderSessionId = SessionId & { readonly [SESSION_ROLE_BRAND]: "builder" };
export type TaskId = string & { readonly [TASK_ID_BRAND]: true };
export type SlotId = string & { readonly [SLOT_ID_BRAND]: true };
export type AbsolutePath = string & { readonly [ABSOLUTE_PATH_BRAND]: true };
export type WorkspaceRoot = AbsolutePath & { readonly [WORKSPACE_ROOT_BRAND]: true };

export type SessionRoleBrand = "planner" | "builder";

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_ID_CHAR_RE = /[\u0000\r\n]/;

function isValidOpaqueId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.trim().length > 0 &&
    !FORBIDDEN_ID_CHAR_RE.test(raw) &&
    !UNSAFE_OBJECT_KEYS.has(raw)
  );
}

export function parseSessionId(raw: unknown): SessionId | null {
  return isValidOpaqueId(raw) ? (raw as SessionId) : null;
}

export function requireSessionId(raw: unknown, label = "sessionId"): SessionId {
  const parsed = parseSessionId(raw);
  if (parsed === null) {
    throw new Error(`Invalid ${label}`);
  }
  return parsed;
}

export function asPlannerSessionId(sessionId: SessionId, role: "planner"): PlannerSessionId;
export function asPlannerSessionId(sessionId: SessionId, role: SessionRoleBrand | undefined): PlannerSessionId | null;
export function asPlannerSessionId(sessionId: SessionId, role: SessionRoleBrand | undefined): PlannerSessionId | null {
  return role === "planner" ? (sessionId as PlannerSessionId) : null;
}

export function asBuilderSessionId(sessionId: SessionId, role: "builder"): BuilderSessionId;
export function asBuilderSessionId(sessionId: SessionId, role: SessionRoleBrand | undefined): BuilderSessionId | null;
export function asBuilderSessionId(sessionId: SessionId, role: SessionRoleBrand | undefined): BuilderSessionId | null {
  return role === "builder" ? (sessionId as BuilderSessionId) : null;
}

export function parseTaskId(raw: unknown): TaskId | null {
  return isValidOpaqueId(raw) ? (raw as TaskId) : null;
}

export function requireTaskId(raw: unknown, label = "taskId"): TaskId {
  const parsed = parseTaskId(raw);
  if (parsed === null) {
    throw new Error(`Invalid ${label}`);
  }
  return parsed;
}

export function parseSlotId(raw: unknown): SlotId | null {
  return isValidOpaqueId(raw) ? (raw as SlotId) : null;
}

export function requireSlotId(raw: unknown, label = "slotId"): SlotId {
  const parsed = parseSlotId(raw);
  if (parsed === null) {
    throw new Error(`Invalid ${label}`);
  }
  return parsed;
}

function isAbsolutePathForPlatform(raw: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? path.win32.isAbsolute(raw) : path.posix.isAbsolute(raw);
}

export function parseAbsolutePath(raw: unknown, platform: NodeJS.Platform = process.platform): AbsolutePath | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.includes("\0") ||
    UNSAFE_OBJECT_KEYS.has(raw) ||
    !isAbsolutePathForPlatform(raw, platform)
  ) {
    return null;
  }
  return raw as AbsolutePath;
}

export function requireAbsolutePath(
  raw: unknown,
  label = "absolute path",
  platform: NodeJS.Platform = process.platform,
): AbsolutePath {
  const parsed = parseAbsolutePath(raw, platform);
  if (parsed === null) {
    throw new Error(`Invalid ${label}`);
  }
  return parsed;
}

export function parseWorkspaceRoot(raw: unknown, platform: NodeJS.Platform = process.platform): WorkspaceRoot | null {
  const abs = parseAbsolutePath(raw, platform);
  return abs === null ? null : (abs as WorkspaceRoot);
}

export function requireWorkspaceRoot(
  raw: unknown,
  label = "workspace root",
  platform: NodeJS.Platform = process.platform,
): WorkspaceRoot {
  const parsed = parseWorkspaceRoot(raw, platform);
  if (parsed === null) {
    throw new Error(`Invalid ${label}`);
  }
  return parsed;
}
