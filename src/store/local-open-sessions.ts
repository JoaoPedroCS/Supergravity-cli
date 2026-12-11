import path from "node:path";
import { isRecord } from "../util/guards.js";
import { readJsonRecord, writeJsonAtomic } from "./atomic-file.js";
import { createStateFile } from "./state-file.js";
import { resolveStateDir } from "./state-dir.js";

export interface PersistedOpenSession {
  sessionId: string;
  cwd: string;
  title?: string;
  firstPrompt?: string;
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
}

export type OpenSessionsByWorkspace = Record<string, PersistedOpenSession[]>;

export interface LocalOpenSessionsStore {
  getForWorkspace(workspaceRoot: string): PersistedOpenSession[];
  upsert(workspaceRoot: string, entry: PersistedOpenSession): PersistedOpenSession[];
  remove(workspaceRoot: string, sessionId: string): PersistedOpenSession[];
}

const MAX_SESSIONS_PER_WORKSPACE = 50;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const OPTIONAL_STRING_KEYS = [
  "title",
  "firstPrompt",
  "modelId",
  "thoughtLevel",
  "modeId",
] as const;

export function resolveOpenSessionsPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
  return path.join(resolveStateDir(env, homeDir), "open-sessions.json");
}

function sanitizeEntry(raw: unknown): PersistedOpenSession | null {
  if (!isRecord(raw)) {
    return null;
  }
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim() : "";
  if (!sessionId || !cwd || UNSAFE_KEYS.has(sessionId)) {
    return null;
  }
  const entry: PersistedOpenSession = { sessionId, cwd };
  for (const key of OPTIONAL_STRING_KEYS) {
    const val = raw[key];
    if (typeof val === "string" && val.trim().length > 0) {
      entry[key] = val.trim();
    }
  }
  return entry;
}

function entriesEqual(a: PersistedOpenSession, b: PersistedOpenSession): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.cwd === b.cwd &&
    a.title === b.title &&
    a.firstPrompt === b.firstPrompt &&
    a.modelId === b.modelId &&
    a.thoughtLevel === b.thoughtLevel &&
    a.modeId === b.modeId
  );
}

/**
 * Safely load and validate `open-sessions.json`. Returns `{}` if missing or malformed.
 */
export function loadOpenSessions(
  filePath: string = resolveOpenSessionsPath(),
): OpenSessionsByWorkspace {
  const parsed = readJsonRecord(filePath);
  const result: OpenSessionsByWorkspace = {};
  for (const [workspaceRoot, rawList] of Object.entries(parsed)) {
    if (UNSAFE_KEYS.has(workspaceRoot) || !Array.isArray(rawList)) {
      continue;
    }
    const seen = new Set<string>();
    const list: PersistedOpenSession[] = [];
    for (const item of rawList) {
      const clean = sanitizeEntry(item);
      if (clean && !seen.has(clean.sessionId)) {
        seen.add(clean.sessionId);
        list.push(clean);
        if (list.length >= MAX_SESSIONS_PER_WORKSPACE) {
          break;
        }
      }
    }
    if (list.length > 0) {
      result[workspaceRoot] = list;
    }
  }
  return result;
}

/**
 * Persist `open-sessions.json` atomically with `0o700` parent dir and `0o600` file permissions.
 */
export function saveOpenSessions(
  map: OpenSessionsByWorkspace,
  filePath: string = resolveOpenSessionsPath(),
): void {
  writeJsonAtomic(filePath, map);
}

function getWorkspaceList(
  map: OpenSessionsByWorkspace,
  workspaceRoot: string,
): PersistedOpenSession[] {
  return Object.hasOwn(map, workspaceRoot) ? map[workspaceRoot]! : [];
}

function buildOpenSessionsStore(
  readLatest: () => OpenSessionsByWorkspace,
  commit: (nextMap: OpenSessionsByWorkspace) => void,
  initial: OpenSessionsByWorkspace,
): LocalOpenSessionsStore {
  let currentMap: OpenSessionsByWorkspace = initial;

  return {
    getForWorkspace(workspaceRoot: string): PersistedOpenSession[] {
      if (UNSAFE_KEYS.has(workspaceRoot)) {
        return [];
      }
      return getWorkspaceList(currentMap, workspaceRoot);
    },
    upsert(workspaceRoot: string, rawEntry: PersistedOpenSession): PersistedOpenSession[] {
      if (UNSAFE_KEYS.has(workspaceRoot)) {
        return [];
      }
      const clean = sanitizeEntry(rawEntry);
      if (!clean) {
        return getWorkspaceList(currentMap, workspaceRoot);
      }
      const latest = readLatest();
      const existingList = getWorkspaceList(latest, workspaceRoot);
      const existingIdx = existingList.findIndex((e) => e.sessionId === clean.sessionId);
      if (existingIdx === 0 && entriesEqual(existingList[0]!, clean)) {
        currentMap = latest;
        return existingList;
      }
      const nextList = [
        clean,
        ...existingList.filter((e) => e.sessionId !== clean.sessionId),
      ].slice(0, MAX_SESSIONS_PER_WORKSPACE);
      const nextMap: OpenSessionsByWorkspace = {
        ...latest,
        [workspaceRoot]: nextList,
      };
      commit(nextMap);
      currentMap = nextMap;
      return nextList;
    },
    remove(workspaceRoot: string, sessionId: string): PersistedOpenSession[] {
      if (UNSAFE_KEYS.has(workspaceRoot)) {
        return [];
      }
      const latest = readLatest();
      const existingList = getWorkspaceList(latest, workspaceRoot);
      const nextList = existingList.filter((e) => e.sessionId !== sessionId);
      if (nextList.length === existingList.length) {
        currentMap = latest;
        return existingList;
      }
      const nextMap: OpenSessionsByWorkspace = { ...latest };
      if (nextList.length === 0) {
        delete nextMap[workspaceRoot];
      } else {
        nextMap[workspaceRoot] = nextList;
      }
      commit(nextMap);
      currentMap = nextMap;
      return nextList;
    },
  };
}

export function createInMemoryOpenSessionsStore(
  initial: OpenSessionsByWorkspace = {},
): LocalOpenSessionsStore {
  let map: OpenSessionsByWorkspace = {};
  for (const [key, list] of Object.entries(initial)) {
    if (!UNSAFE_KEYS.has(key)) {
      map[key] = [...list];
    }
  }
  return buildOpenSessionsStore(
    () => map,
    (nextMap) => {
      map = nextMap;
    },
    map,
  );
}

export function createLocalOpenSessionsStore(
  filePath: string = resolveOpenSessionsPath(),
): LocalOpenSessionsStore {
  const file = createStateFile(filePath, loadOpenSessions, saveOpenSessions);
  return buildOpenSessionsStore(file.read, file.write, file.read());
}
