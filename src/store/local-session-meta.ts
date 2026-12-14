import path from "node:path";
import { resolveStateDir } from "./state-dir.js";
import { isRecord } from "../util/guards.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { readJsonRecord, readJsonRecordStrict, writeJsonAtomic } from "./atomic-file.js";
import { createStateFile, type StateFileOptions } from "./state-file.js";

export type SessionRole = "planner" | "builder";

export interface SessionLocalMeta {
  title?: string;
  color?: string;
  /** Extra folders the session may work in (`/add-dir`). */
  additionalDirectories?: string[];
  /** Model, effort and mode the session last ran with (restored on resume). */
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
  role?: SessionRole;
  parentSessionId?: string;
}

export type LocalSessionMetaEntry = SessionLocalMeta;

export type SessionMetaPatch = {
  [K in keyof SessionLocalMeta]?: SessionLocalMeta[K] | undefined;
};

/** Model, effort and mode a session runs with. */
export interface SessionSettings {
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
}

export type SessionLocalMetaMap = Record<string, SessionLocalMeta>;

export interface LocalSessionMetaStore {
  getAll(): SessionLocalMetaMap;
  getSessionMeta(sessionId: string): SessionLocalMeta | undefined;
  setSessionMeta(sessionId: string, patch: SessionMetaPatch): SessionLocalMetaMap;
  setSessionTitleOverride(sessionId: string, title: string): SessionLocalMetaMap;
  setSessionColorOverride(sessionId: string, color: string | undefined): SessionLocalMetaMap;
  setSessionAdditionalDirectories(sessionId: string, dirs: string[]): SessionLocalMetaMap;
  /** Merge the non-empty values into the session's saved settings. */
  setSessionSettings(sessionId: string, settings: SessionSettings): SessionLocalMetaMap;
  /** Wait (bounded) for any contended pending writes to finish. */
  flush?(timeoutMs?: number): Promise<boolean>;
  /** Attempt one nonblocking flush of pending writes. */
  flushSync?(): boolean;
  /** Cancel any scheduled retry timers without discarding pending operations. */
  dispose?(): void;
}

const SETTINGS_KEYS = ["modelId", "thoughtLevel", "modeId"] as const;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidSessionRole(value: unknown): value is SessionRole {
  return value === "planner" || value === "builder";
}

/**
 * Resolve the path to the local session metadata store:
 * `<stateDir>/sessions.json` where `stateDir` is `$XDG_STATE_HOME/supergravity`
 * (absolute `XDG_STATE_HOME` only) or `~/.local/state/supergravity`.
 */
export function resolveSessionsMetaPath(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return path.join(resolveStateDir(env, homeDir), "sessions.json");
}

function sanitizeMetaEntry(entry: unknown): SessionLocalMeta | null {
  if (!isRecord(entry)) {
    return null;
  }
  const meta: SessionLocalMeta = {};
  const title = typeof entry.title === "string" ? cleanTranscriptText(entry.title, { scope: "prose" }).trim() : "";
  if (title.length > 0) {
    meta.title = title;
  }
  if (typeof entry.color === "string" && entry.color.trim().length > 0) {
    meta.color = entry.color.trim();
  }
  for (const key of SETTINGS_KEYS) {
    const value = entry[key];
    if (typeof value === "string" && value.length > 0) {
      meta[key] = value;
    }
  }
  if (Array.isArray(entry.additionalDirectories)) {
    const dirs = entry.additionalDirectories.filter((d): d is string => typeof d === "string" && d.length > 0);
    if (dirs.length > 0) {
      meta.additionalDirectories = dirs;
    }
  }
  if (isValidSessionRole(entry.role)) {
    meta.role = entry.role;
  }
  if (typeof entry.parentSessionId === "string" && entry.parentSessionId.trim().length > 0) {
    meta.parentSessionId = entry.parentSessionId.trim();
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

function parseSessionMetaRecord(parsed: Record<string, unknown>): SessionLocalMetaMap {
  const result: SessionLocalMetaMap = {};
  for (const [sessionId, entry] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(sessionId)) {
      continue;
    }
    const meta = sanitizeMetaEntry(entry);
    if (meta !== null) {
      result[sessionId] = meta;
    }
  }
  return result;
}

/**
 * Safely load and validate `sessions.json`. Returns `{}` if the file is missing,
 * empty, or malformed so startup never crashes on corrupt local metadata.
 */
export function loadSessionMeta(filePath: string = resolveSessionsMetaPath()): SessionLocalMetaMap {
  return parseSessionMetaRecord(readJsonRecord(filePath));
}

function loadSessionMetaStrict(filePath: string): SessionLocalMetaMap {
  return parseSessionMetaRecord(readJsonRecordStrict(filePath));
}

/**
 * Persist `sessions.json` atomically with `0o700` parent directory and `0o600`
 * file permissions via temp-file + `renameSync`.
 */
export function saveSessionMeta(map: SessionLocalMetaMap, filePath: string = resolveSessionsMetaPath()): void {
  writeJsonAtomic(filePath, map);
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function entriesEqual(a: SessionLocalMeta | undefined, b: SessionLocalMeta | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.title === b.title &&
    a.color === b.color &&
    a.modelId === b.modelId &&
    a.thoughtLevel === b.thoughtLevel &&
    a.modeId === b.modeId &&
    a.role === b.role &&
    a.parentSessionId === b.parentSessionId &&
    arraysEqual(a.additionalDirectories, b.additionalDirectories)
  );
}

function mapsEqual(a: SessionLocalMetaMap, b: SessionLocalMetaMap): boolean {
  if (a === b) {
    return true;
  }
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !entriesEqual(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

function applyMetaPatchToEntry(
  existing: SessionLocalMeta | undefined,
  patch: SessionMetaPatch,
): SessionLocalMeta | undefined {
  const next: SessionLocalMeta = existing ? { ...existing } : {};

  if ("title" in patch) {
    if (patch.title === undefined) {
      delete next.title;
    } else if (typeof patch.title === "string") {
      const trimmed = patch.title.trim();
      if (trimmed.length > 0) {
        next.title = trimmed;
      }
    }
  }

  if ("color" in patch) {
    if (patch.color === undefined) {
      delete next.color;
    } else if (typeof patch.color === "string") {
      const trimmed = patch.color.trim();
      if (trimmed.length > 0) {
        next.color = trimmed;
      }
    }
  }

  if ("additionalDirectories" in patch) {
    if (patch.additionalDirectories === undefined) {
      delete next.additionalDirectories;
    } else if (Array.isArray(patch.additionalDirectories)) {
      const dirs = patch.additionalDirectories.filter((d): d is string => typeof d === "string" && d.length > 0);
      if (dirs.length > 0) {
        next.additionalDirectories = dirs;
      } else {
        delete next.additionalDirectories;
      }
    }
  }

  for (const key of SETTINGS_KEYS) {
    if (!(key in patch)) {
      continue;
    }
    const value = patch[key];
    if (value === undefined) {
      delete next[key];
    } else if (typeof value === "string" && value.length > 0) {
      next[key] = value;
    }
  }

  if ("role" in patch) {
    if (patch.role === undefined) {
      delete next.role;
    } else if (isValidSessionRole(patch.role)) {
      next.role = patch.role;
    }
  }

  if ("parentSessionId" in patch) {
    if (patch.parentSessionId === undefined) {
      delete next.parentSessionId;
    } else if (typeof patch.parentSessionId === "string") {
      const trimmed = patch.parentSessionId.trim();
      if (trimmed.length > 0) {
        next.parentSessionId = trimmed;
      }
    }
  }

  return Object.keys(next).length > 0 ? next : undefined;
}

function buildSettingsPatch(settings: SessionSettings): SessionSettings {
  const patch: SessionSettings = {};
  for (const key of SETTINGS_KEYS) {
    const value = settings[key];
    if (typeof value === "string" && value.length > 0) {
      patch[key] = value;
    }
  }
  return patch;
}

type SessionMetaOp = { type: "patch"; sessionId: string; patch: SessionMetaPatch };

function clonePatch(patch: SessionMetaPatch): SessionMetaPatch {
  const copy: SessionMetaPatch = { ...patch };
  if ("additionalDirectories" in patch && Array.isArray(patch.additionalDirectories)) {
    copy.additionalDirectories = [...patch.additionalDirectories];
  }
  return copy;
}

function applySessionMetaOp(
  map: SessionLocalMetaMap,
  op: SessionMetaOp,
): { state: SessionLocalMetaMap; changed: boolean } {
  const existing = Object.hasOwn(map, op.sessionId) ? map[op.sessionId] : undefined;
  const nextEntry = applyMetaPatchToEntry(existing, op.patch);
  if (entriesEqual(existing, nextEntry)) {
    return { state: map, changed: false };
  }
  const nextMap: SessionLocalMetaMap = { ...map };
  if (nextEntry === undefined) {
    delete nextMap[op.sessionId];
  } else {
    nextMap[op.sessionId] = nextEntry;
  }
  return { state: nextMap, changed: true };
}

function buildSessionMetaStore(
  getCurrent: () => SessionLocalMetaMap,
  applyOp: (op: SessionMetaOp) => SessionLocalMetaMap,
  lifecycle?: { flush: (timeoutMs?: number) => Promise<boolean>; flushSync: () => boolean; dispose: () => void },
): LocalSessionMetaStore {
  const setSessionMeta = (sessionId: string, patch: SessionMetaPatch): SessionLocalMetaMap => {
    if (UNSAFE_KEYS.has(sessionId) || Object.keys(patch).length === 0) {
      return getCurrent();
    }
    return applyOp({ type: "patch", sessionId, patch: clonePatch(patch) });
  };

  return {
    getAll(): SessionLocalMetaMap {
      return getCurrent();
    },
    getSessionMeta(sessionId: string): SessionLocalMeta | undefined {
      const currentMap = getCurrent();
      return Object.hasOwn(currentMap, sessionId) ? currentMap[sessionId] : undefined;
    },
    setSessionMeta,
    setSessionTitleOverride(sessionId: string, title: string): SessionLocalMetaMap {
      const trimmed = title.trim();
      return trimmed ? setSessionMeta(sessionId, { title: trimmed }) : getCurrent();
    },
    setSessionColorOverride(sessionId: string, color: string | undefined): SessionLocalMetaMap {
      if (color === undefined) {
        return setSessionMeta(sessionId, { color: undefined });
      }
      const trimmed = color.trim();
      return trimmed ? setSessionMeta(sessionId, { color: trimmed }) : getCurrent();
    },
    setSessionAdditionalDirectories(sessionId: string, dirs: string[]): SessionLocalMetaMap {
      return setSessionMeta(sessionId, { additionalDirectories: [...dirs] });
    },
    setSessionSettings(sessionId: string, settings: SessionSettings): SessionLocalMetaMap {
      const patch = buildSettingsPatch(settings);
      return Object.keys(patch).length > 0 ? setSessionMeta(sessionId, patch) : getCurrent();
    },
    ...(lifecycle ? { flush: lifecycle.flush, flushSync: lifecycle.flushSync, dispose: lifecycle.dispose } : {}),
  };
}

/**
 * Create an in-memory store for local per-session metadata (`title`, `color`,
 * `additionalDirectories`, and saved settings).
 */
export function createInMemorySessionMetaStore(initial: SessionLocalMetaMap = {}): LocalSessionMetaStore {
  let map: SessionLocalMetaMap = { ...initial };
  return buildSessionMetaStore(
    () => map,
    (op) => {
      map = applySessionMetaOp(map, op).state;
      return map;
    },
  );
}

/**
 * Create a file-backed store for local per-session overrides (`title`, `color`).
 */
export function createLocalSessionMetaStore(
  filePath: string = resolveSessionsMetaPath(),
  stateFileOptions?: StateFileOptions<SessionLocalMetaMap>,
): LocalSessionMetaStore {
  const file = createStateFile<SessionLocalMetaMap, SessionMetaOp>({
    filePath,
    loadInitial: loadSessionMeta,
    loadStrict: loadSessionMetaStrict,
    save: saveSessionMeta,
    reduce: applySessionMetaOp,
    equals: mapsEqual,
    ...(stateFileOptions ? { options: stateFileOptions } : {}),
  });
  return buildSessionMetaStore(file.get, file.apply, {
    flush: file.flush,
    flushSync: file.flushSync,
    dispose: file.dispose,
  });
}
