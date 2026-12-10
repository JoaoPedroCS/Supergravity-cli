import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../util/guards.js";
import { writeJsonAtomic } from "./atomic-file.js";
import { resolveStateDir } from "./state-dir.js";

export interface PromptHistoryEntry {
  text: string;
  ts: number;
  cwd: string;
}

export interface LocalHistoryStore {
  /** Workspace-filtered (or all) entries, oldest → newest. */
  list(cwd?: string): readonly PromptHistoryEntry[];
  /** Append trimmed non-empty prompt; deduplicates consecutive duplicates; caps at 500 entries per workspace. */
  record(text: string, cwd: string): void;
}

export const MAX_HISTORY_ENTRIES = 500;
export const MAX_TOTAL_HISTORY_ENTRIES = 5_000;

function capPromptHistory(
  entries: readonly PromptHistoryEntry[],
): PromptHistoryEntry[] {
  const countsByCwd = new Map<string, number>();
  const keptReversed: PromptHistoryEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const count = countsByCwd.get(entry.cwd) ?? 0;
    if (count >= MAX_HISTORY_ENTRIES) {
      continue;
    }
    countsByCwd.set(entry.cwd, count + 1);
    keptReversed.push(entry);
    if (keptReversed.length >= MAX_TOTAL_HISTORY_ENTRIES) {
      break;
    }
  }
  keptReversed.reverse();
  return keptReversed;
}

export function resolveHistoryPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string,
): string {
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

export function loadPromptHistory(
  filePath: string = resolveHistoryPath(),
): PromptHistoryEntry[] {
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
  return capPromptHistory(entries);
}

export function savePromptHistory(
  entries: readonly PromptHistoryEntry[],
  filePath: string = resolveHistoryPath(),
): void {
  writeJsonAtomic(filePath, capPromptHistory(entries));
}

/**
 * Combine persisted workspace history (oldest → newest) with current session user
 * prompts (oldest → newest), deduplicating consecutive duplicates at the seam.
 */
export function mergePromptHistory(
  persisted: readonly PromptHistoryEntry[],
  sessionPrompts: readonly string[],
): string[] {
  const result: string[] = [];
  for (const entry of persisted) {
    const text = entry.text.trim();
    if (text.length > 0 && result[result.length - 1] !== text) {
      result.push(text);
    }
  }
  for (const raw of sessionPrompts) {
    const text = raw.trim();
    if (text.length > 0 && result[result.length - 1] !== text) {
      result.push(text);
    }
  }
  return result;
}

export function createLocalHistoryStore(
  filePath: string = resolveHistoryPath(),
  now: () => number = () => Date.now(),
): LocalHistoryStore {
  let entries = loadPromptHistory(filePath);

  return {
    list(cwd?: string): readonly PromptHistoryEntry[] {
      if (cwd === undefined) {
        return entries.slice();
      }
      return entries.filter((entry) => entry.cwd === cwd);
    },
    record(text: string, cwd: string): void {
      const trimmed = text.trim();
      if (trimmed.length === 0) {
        return;
      }
      const latest = loadPromptHistory(filePath);
      const last = latest[latest.length - 1];
      if (last && last.text === trimmed && last.cwd === cwd) {
        entries = latest;
        return;
      }
      const capped = capPromptHistory([...latest, { text: trimmed, ts: now(), cwd }]);
      savePromptHistory(capped, filePath);
      entries = capped;
    },
  };
}
