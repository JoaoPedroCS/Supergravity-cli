import path from "node:path";
import {
  parseAbsolutePath,
  parseSessionId,
  parseWorkspaceRoot,
  type AbsolutePath,
  type SessionId,
  type WorkspaceRoot,
} from "../domain/ids.js";
import { isRecord } from "../util/guards.js";
import { readJsonRecord, readJsonRecordStrict, writeJsonAtomic } from "./atomic-file.js";
import { createStateFile, type StateFileOptions } from "./state-file.js";
import { resolveStateDir } from "./state-dir.js";

export interface PersistedOpenSession {
  sessionId: SessionId;
  cwd: AbsolutePath;
  title?: string;
  firstPrompt?: string;
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
}

export type OpenSessionsByWorkspace = Record<string, PersistedOpenSession[]>;

export interface OpenSessionUpsertOptions {
  ifPresent?: boolean;
}

export interface LocalOpenSessionsStore {
  getForWorkspace(workspaceRoot: WorkspaceRoot): PersistedOpenSession[];
  upsert(
    workspaceRoot: WorkspaceRoot,
    entry: PersistedOpenSession,
    options?: OpenSessionUpsertOptions,
  ): PersistedOpenSession[];
  remove(workspaceRoot: WorkspaceRoot, sessionId: SessionId): PersistedOpenSession[];
  flush?(timeoutMs?: number): Promise<boolean>;
  flushSync?(): boolean;
  dispose?(): void;
}

const MAX_SESSIONS_PER_WORKSPACE = 50;
const OPTIONAL_STRING_KEYS = ["title", "firstPrompt", "modelId", "thoughtLevel", "modeId"] as const;

export function resolveOpenSessionsPath(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return path.join(resolveStateDir(env, homeDir), "open-sessions.json");
}

function sanitizeEntry(raw: unknown): PersistedOpenSession | null {
  if (!isRecord(raw)) {
    return null;
  }
  const sessionId = parseSessionId(raw.sessionId);
  const cwd = parseAbsolutePath(raw.cwd);
  if (sessionId === null || cwd === null) {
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

function parseOpenSessionsRecord(parsed: Record<string, unknown>): OpenSessionsByWorkspace {
  const result: OpenSessionsByWorkspace = {};
  for (const [rawWorkspaceRoot, rawList] of Object.entries(parsed)) {
    const workspaceRoot = parseWorkspaceRoot(rawWorkspaceRoot);
    if (workspaceRoot === null || !Array.isArray(rawList)) {
      continue;
    }
    const seen = new Set<SessionId>();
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

export function loadOpenSessions(filePath: string = resolveOpenSessionsPath()): OpenSessionsByWorkspace {
  return parseOpenSessionsRecord(readJsonRecord(filePath));
}

function loadOpenSessionsStrict(filePath: string): OpenSessionsByWorkspace {
  return parseOpenSessionsRecord(readJsonRecordStrict(filePath));
}

export function saveOpenSessions(map: OpenSessionsByWorkspace, filePath: string = resolveOpenSessionsPath()): void {
  writeJsonAtomic(filePath, map);
}

function getWorkspaceList(map: OpenSessionsByWorkspace, workspaceRoot: WorkspaceRoot): PersistedOpenSession[] {
  return Object.hasOwn(map, workspaceRoot) ? map[workspaceRoot]! : [];
}

type OpenSessionsOp =
  | { type: "upsert"; workspaceRoot: WorkspaceRoot; entry: PersistedOpenSession; ifPresent: boolean }
  | { type: "remove"; workspaceRoot: WorkspaceRoot; sessionId: SessionId };

function applyOpenSessionsOp(
  map: OpenSessionsByWorkspace,
  op: OpenSessionsOp,
): { state: OpenSessionsByWorkspace; changed: boolean } {
  const existingList = getWorkspaceList(map, op.workspaceRoot);
  if (op.type === "upsert") {
    const existingIdx = existingList.findIndex((e) => e.sessionId === op.entry.sessionId);
    if (op.ifPresent && existingIdx === -1) {
      return { state: map, changed: false };
    }
    if (existingIdx === 0 && entriesEqual(existingList[0]!, op.entry)) {
      return { state: map, changed: false };
    }
    const nextList = [op.entry, ...existingList.filter((e) => e.sessionId !== op.entry.sessionId)].slice(
      0,
      MAX_SESSIONS_PER_WORKSPACE,
    );
    return {
      state: { ...map, [op.workspaceRoot]: nextList },
      changed: true,
    };
  }

  const nextList = existingList.filter((e) => e.sessionId !== op.sessionId);
  if (nextList.length === existingList.length) {
    return { state: map, changed: false };
  }
  const nextMap: OpenSessionsByWorkspace = { ...map };
  if (nextList.length === 0) {
    delete nextMap[op.workspaceRoot];
  } else {
    nextMap[op.workspaceRoot] = nextList;
  }
  return { state: nextMap, changed: true };
}

function buildOpenSessionsStore(
  getCurrent: () => OpenSessionsByWorkspace,
  applyOp: (op: OpenSessionsOp) => OpenSessionsByWorkspace,
  lifecycle?: { flush: (timeoutMs?: number) => Promise<boolean>; flushSync: () => boolean; dispose: () => void },
): LocalOpenSessionsStore {
  return {
    getForWorkspace(workspaceRoot: WorkspaceRoot): PersistedOpenSession[] {
      const validRoot = parseWorkspaceRoot(workspaceRoot);
      if (validRoot === null) {
        return [];
      }
      return getWorkspaceList(getCurrent(), validRoot);
    },
    upsert(
      workspaceRoot: WorkspaceRoot,
      rawEntry: PersistedOpenSession,
      options?: OpenSessionUpsertOptions,
    ): PersistedOpenSession[] {
      const validRoot = parseWorkspaceRoot(workspaceRoot);
      if (validRoot === null) {
        return [];
      }
      const clean = sanitizeEntry(rawEntry);
      if (!clean) {
        return getWorkspaceList(getCurrent(), validRoot);
      }
      const nextMap = applyOp({
        type: "upsert",
        workspaceRoot: validRoot,
        entry: clean,
        ifPresent: options?.ifPresent === true,
      });
      return getWorkspaceList(nextMap, validRoot);
    },
    remove(workspaceRoot: WorkspaceRoot, sessionId: SessionId): PersistedOpenSession[] {
      const validRoot = parseWorkspaceRoot(workspaceRoot);
      const validSessionId = parseSessionId(sessionId);
      if (validRoot === null || validSessionId === null) {
        return [];
      }
      const nextMap = applyOp({ type: "remove", workspaceRoot: validRoot, sessionId: validSessionId });
      return getWorkspaceList(nextMap, validRoot);
    },
    ...(lifecycle ? { flush: lifecycle.flush, flushSync: lifecycle.flushSync, dispose: lifecycle.dispose } : {}),
  };
}

export function createInMemoryOpenSessionsStore(initial: OpenSessionsByWorkspace = {}): LocalOpenSessionsStore {
  let map: OpenSessionsByWorkspace = {};
  for (const [key, list] of Object.entries(initial)) {
    const validRoot = parseWorkspaceRoot(key);
    if (validRoot !== null) {
      map[validRoot] = [...list];
    }
  }
  return buildOpenSessionsStore(
    () => map,
    (op) => {
      map = applyOpenSessionsOp(map, op).state;
      return map;
    },
  );
}

export function createLocalOpenSessionsStore(
  filePath: string = resolveOpenSessionsPath(),
  stateFileOptions?: StateFileOptions<OpenSessionsByWorkspace>,
): LocalOpenSessionsStore {
  const file = createStateFile<OpenSessionsByWorkspace, OpenSessionsOp>({
    filePath,
    loadInitial: loadOpenSessions,
    loadStrict: loadOpenSessionsStrict,
    save: saveOpenSessions,
    reduce: applyOpenSessionsOp,
    ...(stateFileOptions ? { options: stateFileOptions } : {}),
  });
  return buildOpenSessionsStore(file.get, file.apply, {
    flush: file.flush,
    flushSync: file.flushSync,
    dispose: file.dispose,
  });
}
