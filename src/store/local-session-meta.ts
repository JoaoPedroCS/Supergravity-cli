import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state-dir.js";
import { isRecord } from "../util/guards.js";
import { writeFileAtomic } from "./atomic-file.js";

export interface SessionLocalMeta {
  title?: string;
  color?: string;
  /** Extra folders the session may work in (`/add-dir`). */
  additionalDirectories?: string[];
  /** Model, effort and mode the session last ran with (restored on resume). */
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
}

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
  setSessionTitleOverride(sessionId: string, title: string): SessionLocalMetaMap;
  setSessionColorOverride(
    sessionId: string,
    color: string | undefined,
  ): SessionLocalMetaMap;
  setSessionAdditionalDirectories(sessionId: string, dirs: string[]): SessionLocalMetaMap;
  /** Merge the non-empty values into the session's saved settings. */
  setSessionSettings(sessionId: string, settings: SessionSettings): SessionLocalMetaMap;
}

const SETTINGS_KEYS = ["modelId", "thoughtLevel", "modeId"] as const;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Resolve the path to the local session metadata store:
 * `<stateDir>/sessions.json` where `stateDir` is `$XDG_STATE_HOME/supergravity`
 * (absolute `XDG_STATE_HOME` only) or `~/.local/state/supergravity`.
 */
export function resolveSessionsMetaPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "sessions.json");
}

/**
 * Safely load and validate `sessions.json`. Returns `{}` if the file is missing,
 * empty, or malformed so startup never crashes on corrupt local metadata.
 */
export function loadSessionMeta(
  filePath: string = resolveSessionsMetaPath(),
): SessionLocalMetaMap {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return {};
  }

  if (raw.trim().length === 0) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }

  if (!isRecord(parsed)) {
    return {};
  }

  const result: SessionLocalMetaMap = {};
  for (const [sessionId, entry] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(sessionId) || !isRecord(entry)) {
      continue;
    }
    const meta: SessionLocalMeta = {};
    if (typeof entry.title === "string" && entry.title.trim().length > 0) {
      meta.title = entry.title.trim();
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
      const dirs = entry.additionalDirectories.filter(
        (d): d is string => typeof d === "string" && d.length > 0,
      );
      if (dirs.length > 0) {
        meta.additionalDirectories = dirs;
      }
    }
    if (Object.keys(meta).length > 0) {
      result[sessionId] = meta;
    }
  }
  return result;
}

/**
 * Persist `sessions.json` atomically with `0o700` parent directory and `0o600`
 * file permissions via temp-file + `renameSync`.
 */
export function saveSessionMeta(
  map: SessionLocalMetaMap,
  filePath: string = resolveSessionsMetaPath(),
): void {
  writeFileAtomic(filePath, `${JSON.stringify(map, null, 2)}\n`);
}

function applyMetaPatch(
  map: SessionLocalMetaMap,
  sessionId: string,
  patch: SessionLocalMeta,
): SessionLocalMetaMap {
  return {
    ...map,
    [sessionId]: {
      ...map[sessionId],
      ...patch,
    },
  };
}

function clearColorOverride(
  map: SessionLocalMetaMap,
  sessionId: string,
): SessionLocalMetaMap | null {
  const existing = map[sessionId];
  if (!existing || existing.color === undefined) {
    return null;
  }
  const { color: _removed, ...restEntry } = existing;
  if (Object.keys(restEntry).length > 0) {
    return { ...map, [sessionId]: restEntry };
  }
  const { [sessionId]: _deleted, ...restMap } = map;
  return restMap;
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

function buildSessionMetaStore(
  readLatest: () => SessionLocalMetaMap,
  commit: (nextMap: SessionLocalMetaMap) => void,
  initial: SessionLocalMetaMap,
): LocalSessionMetaStore {
  let currentMap: SessionLocalMetaMap = initial;

  const update = (sessionId: string, patch: SessionLocalMeta): SessionLocalMetaMap => {
    const nextMap = applyMetaPatch(readLatest(), sessionId, patch);
    commit(nextMap);
    currentMap = nextMap;
    return currentMap;
  };

  return {
    getAll(): SessionLocalMetaMap {
      return currentMap;
    },
    getSessionMeta(sessionId: string): SessionLocalMeta | undefined {
      return currentMap[sessionId];
    },
    setSessionTitleOverride(sessionId: string, title: string): SessionLocalMetaMap {
      const trimmed = title.trim();
      return trimmed ? update(sessionId, { title: trimmed }) : currentMap;
    },
    setSessionColorOverride(
      sessionId: string,
      color: string | undefined,
    ): SessionLocalMetaMap {
      if (color === undefined) {
        const latest = readLatest();
        const nextMap = clearColorOverride(latest, sessionId);
        if (nextMap === null) {
          currentMap = latest;
          return currentMap;
        }
        commit(nextMap);
        currentMap = nextMap;
        return currentMap;
      }
      const trimmed = color.trim();
      return trimmed ? update(sessionId, { color: trimmed }) : currentMap;
    },
    setSessionAdditionalDirectories(sessionId: string, dirs: string[]): SessionLocalMetaMap {
      return update(sessionId, { additionalDirectories: [...dirs] });
    },
    setSessionSettings(sessionId: string, settings: SessionSettings): SessionLocalMetaMap {
      const patch = buildSettingsPatch(settings);
      return Object.keys(patch).length > 0 ? update(sessionId, patch) : currentMap;
    },
  };
}

/**
 * Create an in-memory store for local per-session metadata (`title`, `color`,
 * `additionalDirectories`, and saved settings).
 */
export function createInMemorySessionMetaStore(
  initial: SessionLocalMetaMap = {},
): LocalSessionMetaStore {
  let map: SessionLocalMetaMap = { ...initial };
  return buildSessionMetaStore(
    () => map,
    (nextMap) => {
      map = nextMap;
    },
    map,
  );
}

/**
 * Create a file-backed store for local per-session overrides (`title`, `color`).
 */
export function createLocalSessionMetaStore(
  filePath: string = resolveSessionsMetaPath(),
): LocalSessionMetaStore {
  return buildSessionMetaStore(
    () => loadSessionMeta(filePath),
    (nextMap) => saveSessionMeta(nextMap, filePath),
    loadSessionMeta(filePath),
  );
}
