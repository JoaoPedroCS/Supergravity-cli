import fs from "node:fs";
import path from "node:path";
import { resolveStatsPath } from "./state-dir.js";
import { isFiniteNonNegative, isRecord } from "../util/guards.js";
import { turnTotalTokens } from "../acp/usage.js";
import type { TurnCompletedEvent } from "./session-store.js";
import { withEnsuredDir, writeFileAtomic } from "./atomic-file.js";

export {
  MIN_TURNS_FOR_EFFORT_MULTIPLIER,
  computeEffortMultiplier,
  formatLocalDateKey,
  summarizeStats,
  type DailyActivityPoint,
  type EffortMultiplierEstimate,
  type ModelDailyTokens,
  type StatsRange,
  type StatsSummary,
} from "./stats-analytics.js";

export interface TurnStatRecord {
  ts: number;
  sessionId: string;
  modelId: string;
  effort: string;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

export interface LocalStatsStore {
  getTurns(): readonly TurnStatRecord[];
  recordTurn(event: TurnCompletedEvent): void;
  subscribe(listener: () => void): () => void;
  flushSync?(): void;
}

/** One-pass validation of a persisted record; `null` when it is unusable. */
export function sanitizeTurnRecord(raw: unknown): TurnStatRecord | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { ts, sessionId, modelId, effort } = raw;
  if (!isFiniteNonNegative(ts)) {
    return null;
  }
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return null;
  }
  if (typeof modelId !== "string" || typeof effort !== "string") {
    return null;
  }

  const rawInput = raw.inputTokens;
  const rawOutput = raw.outputTokens;
  const rawCachedRead = raw.cachedReadTokens;
  const rawCachedWrite = raw.cachedWriteTokens;
  const rawThought = raw.thoughtTokens;
  const rawTotal = raw.totalTokens;

  if (
    rawInput === undefined &&
    rawOutput === undefined &&
    rawCachedRead === undefined &&
    rawCachedWrite === undefined &&
    rawThought === undefined &&
    rawTotal === undefined
  ) {
    return null;
  }
  if (
    (rawInput !== undefined && !isFiniteNonNegative(rawInput)) ||
    (rawOutput !== undefined && !isFiniteNonNegative(rawOutput)) ||
    (rawCachedRead !== undefined && !isFiniteNonNegative(rawCachedRead)) ||
    (rawCachedWrite !== undefined && !isFiniteNonNegative(rawCachedWrite)) ||
    (rawThought !== undefined && !isFiniteNonNegative(rawThought)) ||
    (rawTotal !== undefined && !isFiniteNonNegative(rawTotal))
  ) {
    return null;
  }

  const inputTokens = rawInput ?? 0;
  const outputTokens = rawOutput ?? 0;
  const thoughtTokens = rawThought ?? 0;
  return {
    ts,
    sessionId,
    modelId,
    effort,
    inputTokens,
    outputTokens,
    cachedReadTokens: rawCachedRead ?? 0,
    cachedWriteTokens: rawCachedWrite ?? 0,
    thoughtTokens,
    totalTokens: rawTotal ?? inputTokens + outputTokens + thoughtTokens,
  };
}

/** Convert a raw completed-turn event into a persisted stats record. */
export function toTurnStatRecord(event: TurnCompletedEvent): TurnStatRecord {
  const { usage } = event;
  const count = (n: number | undefined): number => (isFiniteNonNegative(n) ? n : 0);
  return {
    ts: event.ts,
    sessionId: event.sessionId,
    modelId: event.modelId,
    effort: event.effort,
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    cachedReadTokens: count(usage.cachedReadTokens),
    cachedWriteTokens: count(usage.cachedWriteTokens),
    thoughtTokens: count(usage.thoughtTokens),
    totalTokens: turnTotalTokens(usage),
  };
}

function parseJsonLines(raw: string): TurnStatRecord[] {
  const turns: TurnStatRecord[] = [];
  let start = 0;
  const len = raw.length;
  while (start < len) {
    let end = raw.indexOf("\n", start);
    if (end === -1) {
      end = len;
    }
    const line = raw.slice(start, end).trim();
    start = end + 1;
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const record = sanitizeTurnRecord(parsed);
    if (record !== null) {
      turns.push(record);
    }
  }
  return turns;
}

/** Records from the pre-jsonl `stats.json` (a JSON array, or `{ turns: [] }`). */
function readLegacyStats(legacyPath: string): TurnStatRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
  } catch {
    return [];
  }
  const candidates: unknown = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.turns)
      ? parsed.turns
      : null;
  if (!Array.isArray(candidates)) {
    return [];
  }
  const turns: TurnStatRecord[] = [];
  for (const item of candidates) {
    const record = sanitizeTurnRecord(item);
    if (record !== null) {
      turns.push(record);
    }
  }
  return turns;
}

function importLegacyStats(filePath: string, legacyPath: string): TurnStatRecord[] {
  const turns = readLegacyStats(legacyPath);
  if (turns.length === 0) {
    return turns;
  }
  try {
    writeFileAtomic(filePath, turns.map((t) => `${JSON.stringify(t)}\n`).join(""));
  } catch {
    // The import is best-effort; the records are still returned for this run.
  }
  return turns;
}

/**
 * Load Supergravity's own locally recorded turn stats from `stats.jsonl` (one JSON
 * record per line; malformed lines are skipped). When the file is missing and a
 * legacy `stats.json` sits beside it, that file is imported once and left untouched.
 * Unreadable files return `[]` without throwing.
 */
export function loadLocalStats(
  filePath: string = resolveStatsPath(),
  legacyPath: string = path.join(path.dirname(filePath), "stats.json"),
): TurnStatRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    // Only a missing file triggers the one-time legacy import; other failures
    // (EISDIR, EACCES, ...) must not overwrite whatever sits at `filePath`.
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? importLegacyStats(filePath, legacyPath)
      : [];
  }
  return parseJsonLines(raw);
}

function appendLinesSync(lines: string, filePath: string): void {
  if (lines.length === 0) {
    return;
  }
  const fd = withEnsuredDir(path.dirname(filePath), () =>
    fs.openSync(filePath, "a+", 0o600),
  );
  try {
    // A crash can leave a last line without "\n"; start on a fresh line so the
    // new record is not glued onto the truncated one.
    const { size } = fs.fstatSync(fd);
    let prefix = "";
    if (size > 0) {
      const last = Buffer.allocUnsafe(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      prefix = last[0] === 0x0a ? "" : "\n";
    }
    fs.writeSync(fd, `${prefix}${lines}`);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append one record as a single line (`0o700` dir, `0o600` file). Appending a
 * short line is atomic enough that concurrent processes keep each other's turns.
 */
export function appendLocalStat(
  record: TurnStatRecord,
  filePath: string = resolveStatsPath(),
): void {
  appendLinesSync(`${JSON.stringify(record)}\n`, filePath);
}

export const MAX_PENDING_STATS = 500;

/** Create a lazy, buffered file-backed stats store for `stats.jsonl`. */
export function createLocalStatsStore(
  filePath: string = resolveStatsPath(),
): LocalStatsStore & { flushSync(): void } {
  let mutableTurns: TurnStatRecord[] | null = null;
  let snapshot: readonly TurnStatRecord[] | null = null;
  const pending: Array<{ line: string; record: TurnStatRecord }> = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const ensureLoaded = (): TurnStatRecord[] => {
    if (mutableTurns === null) {
      const fromDisk = loadLocalStats(filePath);
      mutableTurns =
        pending.length > 0
          ? [...fromDisk, ...pending.map((item) => item.record)]
          : fromDisk;
    }
    return mutableTurns;
  };

  const clearTimer = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushSync = (): void => {
    clearTimer();
    if (pending.length === 0) {
      return;
    }
    const lines = pending.map((item) => item.line).join("");
    try {
      appendLinesSync(lines, filePath);
    } catch (error) {
      if (pending.length > MAX_PENDING_STATS) {
        pending.splice(0, pending.length - MAX_PENDING_STATS);
      }
      throw error;
    }
    pending.length = 0;
  };

  const scheduleFlush = (): void => {
    if (flushTimer !== null) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      try {
        flushSync();
      } catch {
        // Best-effort background flush; errors must not crash the event loop.
      }
    }, 0);
    flushTimer.unref?.();
  };

  return {
    getTurns(): readonly TurnStatRecord[] {
      const turns = ensureLoaded();
      if (snapshot === null) {
        snapshot = turns.slice();
      }
      return snapshot;
    },
    recordTurn(event: TurnCompletedEvent): void {
      const record = sanitizeTurnRecord(toTurnStatRecord(event));
      if (record === null) {
        return;
      }
      pending.push({ line: `${JSON.stringify(record)}\n`, record });
      scheduleFlush();
      if (mutableTurns !== null) {
        mutableTurns.push(record);
        snapshot = null;
      }
      for (const listener of [...listeners]) {
        listener();
      }
    },
    subscribe(listener: () => void): () => void {
      ensureLoaded();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flushSync,
  };
}
