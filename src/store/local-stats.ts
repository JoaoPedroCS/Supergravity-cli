import fs from "node:fs";
import path from "node:path";
import { baseModelId } from "../domain/models.js";
import { resolveStatsPath } from "./state-dir.js";
import { isFiniteNonNegative, isRecord } from "../util/guards.js";
import { turnTotalTokens } from "../acp/usage.js";
import type { TurnCompletedEvent } from "./session-store.js";
import { writeFileAtomic } from "./atomic-file.js";

export type StatsRange = "all" | "7d" | "30d";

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

export interface DailyActivityPoint {
  dateKey: string;
  tokens: number;
  turns: number;
}

export interface ModelDailyTokens {
  modelId: string;
  totalTokens: number;
  turns: number;
  tokensPerDay: number;
}

export interface StatsSummary {
  range: StatsRange;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  turns: number;
  sessions: number;
  activeDays: number;
  currentStreakDays: number;
  longestStreakDays: number;
  favoriteModelId: string | null;
  heatmap: DailyActivityPoint[];
  perModel: ModelDailyTokens[];
}

export interface EffortMultiplierEstimate {
  ratio: number;
  targetTurns: number;
  defaultLevel: string;
  formatted: string;
}

export interface LocalStatsStore {
  getTurns(): readonly TurnStatRecord[];
  recordTurn(event: TurnCompletedEvent): void;
  subscribe(listener: () => void): () => void;
}

export const MIN_TURNS_FOR_EFFORT_MULTIPLIER = 5;

const MAX_EFFORT_SAMPLE_TURNS = 20;
const YEAR_HEATMAP_DAYS = 365;
const MS_PER_DAY = 86_400_000;

const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
  "thoughtTokens",
  "totalTokens",
] as const;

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

  const tokens: Record<(typeof TOKEN_FIELDS)[number], number | undefined> = {
    inputTokens: undefined,
    outputTokens: undefined,
    cachedReadTokens: undefined,
    cachedWriteTokens: undefined,
    thoughtTokens: undefined,
    totalTokens: undefined,
  };
  let hasAtLeastOneTokenField = false;
  for (const key of TOKEN_FIELDS) {
    const value = raw[key];
    if (value === undefined) {
      continue;
    }
    if (!isFiniteNonNegative(value)) {
      return null;
    }
    tokens[key] = value;
    hasAtLeastOneTokenField = true;
  }
  if (!hasAtLeastOneTokenField) {
    return null;
  }

  const inputTokens = tokens.inputTokens ?? 0;
  const outputTokens = tokens.outputTokens ?? 0;
  const thoughtTokens = tokens.thoughtTokens ?? 0;
  return {
    ts,
    sessionId,
    modelId,
    effort,
    inputTokens,
    outputTokens,
    cachedReadTokens: tokens.cachedReadTokens ?? 0,
    cachedWriteTokens: tokens.cachedWriteTokens ?? 0,
    thoughtTokens,
    totalTokens: tokens.totalTokens ?? inputTokens + outputTokens + thoughtTokens,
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

/** Resolve effective total tokens for a turn, falling back when `totalTokens` is 0. */
function resolveTurnTokens(record: TurnStatRecord): number {
  return record.totalTokens > 0
    ? record.totalTokens
    : record.inputTokens + record.outputTokens + record.thoughtTokens;
}

export function formatLocalDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseLocalDateKey(dateKey: string): {
  year: number;
  monthIndex: number;
  day: number;
} {
  const [y, m, d] = dateKey.split("-").map(Number);
  return { year: y!, monthIndex: m! - 1, day: d! };
}

function shiftLocalDateKey(dateKey: string, deltaDays: number): string {
  const { year, monthIndex, day } = parseLocalDateKey(dateKey);
  // Use local noon to avoid midnight DST transitions shifting the calendar day.
  return formatLocalDateKey(new Date(year, monthIndex, day + deltaDays, 12).getTime());
}

function daysBetweenDateKeys(startKey: string, endKey: string): number {
  const s = parseLocalDateKey(startKey);
  const e = parseLocalDateKey(endKey);
  return Math.round(
    (Date.UTC(e.year, e.monthIndex, e.day) - Date.UTC(s.year, s.monthIndex, s.day)) /
      MS_PER_DAY,
  );
}

function parseJsonLines(raw: string): TurnStatRecord[] {
  const turns: TurnStatRecord[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) {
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
 * Append one record as a single line (`0o700` dir, `0o600` file). Appending a
 * short line is atomic enough that concurrent processes keep each other's turns.
 */
export function appendLocalStat(
  record: TurnStatRecord,
  filePath: string = resolveStatsPath(),
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(filePath, "a", 0o600);
  try {
    // A crash can leave a last line without "\n"; start on a fresh line so the
    // new record is not glued onto the truncated one.
    const { size } = fs.fstatSync(fd);
    let prefix = "";
    if (size > 0) {
      const last = Buffer.alloc(1);
      const readFd = fs.openSync(filePath, "r");
      try {
        fs.readSync(readFd, last, 0, 1, size - 1);
      } finally {
        fs.closeSync(readFd);
      }
      prefix = last[0] === 0x0a ? "" : "\n";
    }
    fs.writeSync(fd, `${prefix}${JSON.stringify(record)}\n`);
  } finally {
    fs.closeSync(fd);
  }
}

/** Create a file-backed stats store that appends each recorded turn to `stats.jsonl`. */
export function createLocalStatsStore(
  filePath: string = resolveStatsPath(),
): LocalStatsStore {
  let currentTurns: readonly TurnStatRecord[] = loadLocalStats(filePath);
  const listeners = new Set<() => void>();

  return {
    getTurns(): readonly TurnStatRecord[] {
      return currentTurns;
    },
    recordTurn(event: TurnCompletedEvent): void {
      const record = sanitizeTurnRecord(toTurnStatRecord(event));
      if (record === null) {
        return;
      }
      appendLocalStat(record, filePath);
      currentTurns = [...currentTurns, record];
      for (const listener of [...listeners]) {
        listener();
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function computeStreaks(
  sortedDateKeys: readonly string[],
  todayKey: string,
): { currentStreakDays: number; longestStreakDays: number } {
  if (sortedDateKeys.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  let longestStreakDays = 1;
  let run = 1;
  for (let i = 1; i < sortedDateKeys.length; i += 1) {
    const prevKey = sortedDateKeys[i - 1]!;
    const currKey = sortedDateKeys[i]!;
    if (shiftLocalDateKey(prevKey, 1) === currKey) {
      run += 1;
      if (run > longestStreakDays) {
        longestStreakDays = run;
      }
    } else {
      run = 1;
    }
  }

  const activeSet = new Set(sortedDateKeys);
  const yesterdayKey = shiftLocalDateKey(todayKey, -1);
  let cursor: string | null = activeSet.has(todayKey)
    ? todayKey
    : activeSet.has(yesterdayKey)
      ? yesterdayKey
      : null;

  let currentStreakDays = 0;
  while (cursor !== null && activeSet.has(cursor)) {
    currentStreakDays += 1;
    cursor = shiftLocalDateKey(cursor, -1);
  }

  return { currentStreakDays, longestStreakDays };
}

/**
 * Aggregate recorded turn stats over `"all"`, `"7d"` (today and prior 6 days),
 * or `"30d"` (today and prior 29 days), plus a 365-day chronological year heatmap.
 */
export function summarizeStats(
  turns: readonly TurnStatRecord[],
  range: StatsRange,
  now: number = Date.now(),
): StatsSummary {
  const todayKey = formatLocalDateKey(now);
  const yearStartKey = shiftLocalDateKey(todayKey, -(YEAR_HEATMAP_DAYS - 1));
  const rangeStartKey =
    range === "7d"
      ? shiftLocalDateKey(todayKey, -6)
      : range === "30d"
        ? shiftLocalDateKey(todayKey, -29)
        : null;

  const heatmapBuckets = new Map<string, { tokens: number; turns: number }>();
  const rangedDateKeys = new Set<string>();
  const sessionIds = new Set<string>();
  const modelTotals = new Map<string, { totalTokens: number; turns: number }>();

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  let rangedTurnCount = 0;
  let minRangedKey: string | null = null;
  let maxRangedKey: string | null = null;

  for (const turn of turns) {
    const dateKey = formatLocalDateKey(turn.ts);
    const turnTotal = resolveTurnTokens(turn);

    if (dateKey >= yearStartKey && dateKey <= todayKey) {
      const existingDay = heatmapBuckets.get(dateKey);
      if (existingDay) {
        existingDay.tokens += turnTotal;
        existingDay.turns += 1;
      } else {
        heatmapBuckets.set(dateKey, { tokens: turnTotal, turns: 1 });
      }
    }

    if (rangeStartKey !== null && (dateKey < rangeStartKey || dateKey > todayKey)) {
      continue;
    }

    rangedTurnCount += 1;
    totalTokens += turnTotal;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    cachedReadTokens += turn.cachedReadTokens;
    cachedWriteTokens += turn.cachedWriteTokens;
    thoughtTokens += turn.thoughtTokens;
    rangedDateKeys.add(dateKey);
    sessionIds.add(turn.sessionId);

    if (minRangedKey === null || dateKey < minRangedKey) {
      minRangedKey = dateKey;
    }
    if (maxRangedKey === null || dateKey > maxRangedKey) {
      maxRangedKey = dateKey;
    }

    const existingModel = modelTotals.get(turn.modelId);
    if (existingModel) {
      existingModel.totalTokens += turnTotal;
      existingModel.turns += 1;
    } else {
      modelTotals.set(turn.modelId, { totalTokens: turnTotal, turns: 1 });
    }
  }

  const heatmap: DailyActivityPoint[] = [...heatmapBuckets.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dateKey, stats]) => ({
      dateKey,
      tokens: stats.tokens,
      turns: stats.turns,
    }));

  const sortedRangedDates = [...rangedDateKeys].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const { currentStreakDays, longestStreakDays } = computeStreaks(
    sortedRangedDates,
    todayKey,
  );

  let favoriteModelId: string | null = null;
  let favoriteTurns = -1;
  let favoriteTokens = -1;
  for (const [modelId, stats] of modelTotals.entries()) {
    if (
      stats.turns > favoriteTurns ||
      (stats.turns === favoriteTurns && stats.totalTokens > favoriteTokens) ||
      (stats.turns === favoriteTurns &&
        stats.totalTokens === favoriteTokens &&
        favoriteModelId !== null &&
        modelId.localeCompare(favoriteModelId) < 0)
    ) {
      favoriteModelId = modelId;
      favoriteTurns = stats.turns;
      favoriteTokens = stats.totalTokens;
    }
  }

  const spanDays =
    range === "7d"
      ? 7
      : range === "30d"
        ? 30
        : minRangedKey === null || maxRangedKey === null
          ? 1
          : Math.max(
              1,
              daysBetweenDateKeys(
                minRangedKey,
                maxRangedKey > todayKey ? maxRangedKey : todayKey,
              ) + 1,
            );

  const perModel: ModelDailyTokens[] = [...modelTotals.entries()]
    .map(([modelId, stats]) => ({
      modelId,
      totalTokens: stats.totalTokens,
      turns: stats.turns,
      tokensPerDay: stats.totalTokens / spanDays,
    }))
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.turns - a.turns ||
        a.modelId.localeCompare(b.modelId),
    );

  return {
    range,
    totalTokens,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    turns: rangedTurnCount,
    sessions: sessionIds.size,
    activeDays: sortedRangedDates.length,
    currentStreakDays,
    longestStreakDays,
    favoriteModelId,
    heatmap,
    perModel,
  };
}

/**
 * Estimate measured token-spend ratio for `targetLevel` relative to `defaultLevel`
 * on the same base model over the most recent up to 20 turns per level.
 * Returns `null` unless both levels have `>= 5` turns and `defaultMean > 0`.
 */
export function computeEffortMultiplier(
  turns: readonly TurnStatRecord[],
  modelId: string,
  targetLevel: string,
  defaultLevel: string | null,
): EffortMultiplierEstimate | null {
  if (defaultLevel === null) {
    return null;
  }
  const normalizedTarget = targetLevel.trim().toLowerCase();
  const normalizedDefault = defaultLevel.trim().toLowerCase();
  const targetBaseId = baseModelId(modelId);

  if (
    !targetBaseId ||
    !normalizedTarget ||
    !normalizedDefault ||
    normalizedTarget === normalizedDefault
  ) {
    return null;
  }

  const targetMatches: TurnStatRecord[] = [];
  const defaultMatches: TurnStatRecord[] = [];

  for (const turn of turns) {
    if (baseModelId(turn.modelId) !== targetBaseId) {
      continue;
    }
    const effort = turn.effort.trim().toLowerCase();
    if (effort === normalizedTarget) {
      targetMatches.push(turn);
    } else if (effort === normalizedDefault) {
      defaultMatches.push(turn);
    }
  }

  if (
    targetMatches.length < MIN_TURNS_FOR_EFFORT_MULTIPLIER ||
    defaultMatches.length < MIN_TURNS_FOR_EFFORT_MULTIPLIER
  ) {
    return null;
  }

  const recentTarget = [...targetMatches]
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_EFFORT_SAMPLE_TURNS);
  const recentDefault = [...defaultMatches]
    .sort((a, b) => a.ts - b.ts)
    .slice(-MAX_EFFORT_SAMPLE_TURNS);

  const targetSum = recentTarget.reduce((sum, t) => sum + resolveTurnTokens(t), 0);
  const defaultSum = recentDefault.reduce((sum, t) => sum + resolveTurnTokens(t), 0);

  const targetMean = targetSum / recentTarget.length;
  const defaultMean = defaultSum / recentDefault.length;
  if (!(defaultMean > 0) || !Number.isFinite(targetMean)) {
    return null;
  }

  const ratio = targetMean / defaultMean;
  if (!Number.isFinite(ratio) || !(ratio > 0)) {
    return null;
  }
  const ratioText = ratio.toFixed(1).replace(/\.0$/, "");
  const targetTurns = recentTarget.length;

  return {
    ratio,
    targetTurns,
    defaultLevel: normalizedDefault,
    formatted: `≈${ratioText}× vs ${normalizedDefault} · your last ${targetTurns} turns`,
  };
}
