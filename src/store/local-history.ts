import fs from "node:fs";
import path from "node:path";
import { isResolvedPathUnderRoot } from "../acp/workspace.js";
import { isRecord } from "../util/guards.js";
import { readJsonStrict, writeJsonAtomic } from "./atomic-file.js";
import { createStateFile, type StateFileOptions } from "./state-file.js";
import { resolveStateDir } from "./state-dir.js";

export interface PromptHistoryEntry {
  text: string;
  ts: number;
  cwd: string;
}

export interface LocalHistoryStore {
  /**
   * Entries of one workspace or of several (see `historyReadKeys`), or all of them, in file
   * order, which is oldest → newest across workspaces.
   */
  list(cwd?: string | readonly string[]): readonly PromptHistoryEntry[];
  /**
   * Append a trimmed non-empty prompt; skips consecutive duplicates and prompts longer
   * than MAX_HISTORY_ENTRY_LENGTH; caps the file per workspace and overall.
   */
  record(text: string, cwd: string): void;
  /** Wait (bounded) for any contended pending writes to finish. */
  flush?(timeoutMs?: number): Promise<boolean>;
  /** Attempt one nonblocking flush of pending writes. */
  flushSync?(): boolean;
  /** Cancel any scheduled retry timers without discarding pending operations. */
  dispose?(): void;
}

export const MAX_HISTORY_ENTRIES_PER_CWD = 500;
export const MAX_HISTORY_ENTRIES = 5_000;
/** Longest recorded prompt, in UTF-16 code units. */
export const MAX_HISTORY_ENTRY_LENGTH = 16 * 1024;
/** Most prompt text bytes kept in all, since every submit rewrites the file. */
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;

/**
 * Keep the newest entries: MAX_HISTORY_ENTRIES_PER_CWD per workspace, and MAX_HISTORY_ENTRIES
 * and MAX_HISTORY_BYTES of text in all.
 */
function capHistory(entries: readonly PromptHistoryEntry[]): PromptHistoryEntry[] {
  const perCwd = new Map<string, number>();
  const kept: PromptHistoryEntry[] = [];
  let bytes = 0;
  for (let i = entries.length - 1; i >= 0 && kept.length < MAX_HISTORY_ENTRIES; i -= 1) {
    const entry = entries[i]!;
    const count = perCwd.get(entry.cwd) ?? 0;
    if (count < MAX_HISTORY_ENTRIES_PER_CWD) {
      bytes += Buffer.byteLength(entry.text);
      if (bytes > MAX_HISTORY_BYTES) {
        break;
      }
      perCwd.set(entry.cwd, count + 1);
      kept.push(entry);
    }
  }
  return kept.reverse();
}

export function resolveHistoryPath(env: NodeJS.ProcessEnv = process.env, homeDir?: string): string {
  return path.join(resolveStateDir(env, homeDir), "history.json");
}

function sanitizeHistoryEntry(raw: unknown): PromptHistoryEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (typeof raw.text !== "string") {
    return null;
  }
  const text = raw.text.trim();
  if (text.length === 0) {
    return null;
  }
  const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : 0;
  const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
  return { text, ts, cwd };
}

export function loadPromptHistory(filePath: string = resolveHistoryPath()): PromptHistoryEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const entries: PromptHistoryEntry[] = [];
  for (const item of parsed) {
    const entry = sanitizeHistoryEntry(item);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return capHistory(entries);
}

function loadPromptHistoryStrict(filePath: string): PromptHistoryEntry[] {
  const parsed = readJsonStrict(filePath);
  if (parsed === undefined) {
    return [];
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array in ${path.basename(filePath)}`);
  }
  const entries: PromptHistoryEntry[] = [];
  for (const item of parsed) {
    const entry = sanitizeHistoryEntry(item);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  return capHistory(entries);
}

type HistoryOp = { type: "record"; entry: PromptHistoryEntry };

function applyHistoryOp(state: PromptHistoryEntry[], op: HistoryOp): { state: PromptHistoryEntry[]; changed: boolean } {
  const last = state[state.length - 1];
  if (last && last.text === op.entry.text && last.cwd === op.entry.cwd) {
    return { state, changed: false };
  }
  return { state: capHistory([...state, op.entry]), changed: true };
}

const IMAGE_CHIP_TEXT_RE = /\[Image #\d+\] ?/g;

function trimmedNonRepeating(texts: Iterable<string>): string[] {
  const result: string[] = [];
  for (const raw of texts) {
    const text = raw.trim();
    if (text.length > 0 && text.length <= MAX_HISTORY_ENTRY_LENGTH && result[result.length - 1] !== text) {
      result.push(text);
    }
  }
  return result;
}

/**
 * Combine persisted workspace history (oldest → newest) with current session user
 * prompts (oldest → newest, as the transcript shows them). Their `[Image #N]` chips are
 * dropped: history recalls text only, and like `record` it skips prompts over
 * MAX_HISTORY_ENTRY_LENGTH. `record` persists every sent prompt, so a session prompt
 * already in the persisted list (possibly interleaved with another session's prompts in
 * the same workspace) is not repeated; only never-recorded ones are appended.
 */
export function mergePromptHistory(
  persisted: readonly PromptHistoryEntry[],
  sessionPrompts: readonly string[],
): string[] {
  const history = trimmedNonRepeating(persisted.map((entry) => entry.text));
  const known = new Set(history);
  const session = trimmedNonRepeating(sessionPrompts.map((text) => text.replace(IMAGE_CHIP_TEXT_RE, ""))).filter(
    (text) => !known.has(text),
  );
  return session.length === 0 ? history : trimmedNonRepeating([...history, ...session]);
}

/**
 * The history keys a session reads: its own folder, plus the project root when the session
 * sits in a subfolder of it. Prompts are always recorded under the session's own folder, so
 * history from before a launch in a subfolder (recorded at the root) is still recalled.
 */
export function historyReadKeys(sessionCwd: string, projectRoot: string): string[] {
  const win = process.platform === "win32";
  const same = win ? sessionCwd.toLowerCase() === projectRoot.toLowerCase() : sessionCwd === projectRoot;
  return !same && isResolvedPathUnderRoot(sessionCwd, projectRoot) ? [sessionCwd, projectRoot] : [sessionCwd];
}

export function createLocalHistoryStore(
  filePath: string = resolveHistoryPath(),
  now: () => number = () => Date.now(),
  stateFileOptions?: StateFileOptions<PromptHistoryEntry[]>,
): LocalHistoryStore {
  const file = createStateFile<PromptHistoryEntry[], HistoryOp>({
    filePath,
    loadInitial: loadPromptHistory,
    loadStrict: loadPromptHistoryStrict,
    save: (value, target) => writeJsonAtomic(target, value),
    reduce: applyHistoryOp,
    ...(stateFileOptions ? { options: stateFileOptions } : {}),
  });

  return {
    list(cwd?: string | readonly string[]): readonly PromptHistoryEntry[] {
      const entries = file.get();
      if (cwd === undefined) {
        return entries.slice();
      }
      const keys = typeof cwd === "string" ? [cwd] : cwd;
      return entries.filter((entry) => keys.includes(entry.cwd));
    },
    record(text: string, cwd: string): void {
      const trimmed = text.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_HISTORY_ENTRY_LENGTH) {
        return;
      }
      file.apply({ type: "record", entry: { text: trimmed, ts: now(), cwd } });
    },
    flush(timeoutMs?: number): Promise<boolean> {
      return file.flush(timeoutMs);
    },
    flushSync(): boolean {
      return file.flushSync();
    },
    dispose(): void {
      file.dispose();
    },
  };
}
