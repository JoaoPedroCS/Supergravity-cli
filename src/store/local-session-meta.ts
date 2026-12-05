import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionLocalMeta {
  title?: string;
  color?: string;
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
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolve the path to the local session metadata store:
 * `$XDG_STATE_HOME/anti-friction/sessions.json` when `XDG_STATE_HOME` is
 * non-empty and absolute, otherwise `~/.local/state/anti-friction/sessions.json`.
 */
export function resolveSessionsMetaPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  const effectiveHome = homeDir ?? (env.HOME?.trim() || os.homedir());
  const xdg = env.XDG_STATE_HOME?.trim();
  const stateHome =
    xdg && path.isAbsolute(xdg)
      ? xdg
      : path.join(effectiveHome, ".local", "state");
  return path.join(stateHome, "anti-friction", "sessions.json");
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

  if (!isPlainObject(parsed)) {
    return {};
  }

  const result: SessionLocalMetaMap = {};
  for (const [sessionId, entry] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(sessionId) || !isPlainObject(entry)) {
      continue;
    }
    const meta: SessionLocalMeta = {};
    if (typeof entry.title === "string" && entry.title.trim().length > 0) {
      meta.title = entry.title.trim();
    }
    if (typeof entry.color === "string" && entry.color.trim().length > 0) {
      meta.color = entry.color.trim();
    }
    if (meta.title !== undefined || meta.color !== undefined) {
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
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpName = `.sessions.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const payload = `${JSON.stringify(map, null, 2)}\n`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fs.writeSync(fd, payload, null, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if temp file was never created or already moved.
    }
    throw error;
  }
}

/**
 * Create a file-backed store for local per-session overrides (`title`, `color`).
 */
export function createLocalSessionMetaStore(
  filePath: string = resolveSessionsMetaPath(),
): LocalSessionMetaStore {
  let currentMap: SessionLocalMetaMap = loadSessionMeta(filePath);

  const updateEntry = (
    sessionId: string,
    patch: SessionLocalMeta,
  ): SessionLocalMetaMap => {
    const nextMap: SessionLocalMetaMap = {
      ...currentMap,
      [sessionId]: {
        ...currentMap[sessionId],
        ...patch,
      },
    };
    saveSessionMeta(nextMap, filePath);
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
      if (!trimmed) {
        return currentMap;
      }
      return updateEntry(sessionId, { title: trimmed });
    },
    setSessionColorOverride(
      sessionId: string,
      color: string | undefined,
    ): SessionLocalMetaMap {
      if (color === undefined) {
        const existing = currentMap[sessionId];
        if (!existing || existing.color === undefined) {
          return currentMap;
        }
        const { color: _removed, ...restEntry } = existing;
        const nextMap: SessionLocalMetaMap = { ...currentMap };
        if (restEntry.title !== undefined) {
          nextMap[sessionId] = restEntry;
        } else {
          delete nextMap[sessionId];
        }
        saveSessionMeta(nextMap, filePath);
        currentMap = nextMap;
        return currentMap;
      }
      const trimmed = color.trim();
      if (!trimmed) {
        return currentMap;
      }
      return updateEntry(sessionId, { color: trimmed });
    },
  };
}
