import fs from "node:fs";
import path from "node:path";
import { VALID_EFFORT_LEVELS } from "./local-config.js";
import { resolveStatsPath } from "./state-dir.js";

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
  recordTurn(record: TurnStatRecord): void;
  subscribe(listener: () => void): () => void;
}

export const MIN_TURNS_FOR_EFFORT_MULTIPLIER = 5;

const MAX_EFFORT_SAMPLE_TURNS = 20;
const YEAR_HEATMAP_DAYS = 365;
const MS_PER_DAY = 86_400_000;
const EFFORT_SUFFIX_RE = new RegExp(`-(?:${VALID_EFFORT_LEVELS.join("|")})$`, "i");

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function sanitizeTurnRecord(raw: unknown): TurnStatRecord | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const ts = parseNonNegativeNumber(raw.ts);
  if (ts === null) {
    return null;
  }
  if (typeof raw.sessionId !== "string" || raw.sessionId.length === 0) {
    return null;
  }
  if (typeof raw.modelId !== "string" || typeof raw.effort !== "string") {
    return null;
  }

  const tokenKeys = [
    "inputTokens",
    "outputTokens",
    "cachedReadTokens",
    "cachedWriteTokens",
    "thoughtTokens",
    "totalTokens",
  ] as const;
  let hasAtLeastOneTokenField = false;
  for (const key of tokenKeys) {
    const val = raw[key];
    if (val !== undefined) {
      if (parseNonNegativeNumber(val) === null) {
        return null;
      }
      hasAtLeastOneTokenField = true;
    }
  }
  if (!hasAtLeastOneTokenField) {
    return null;
  }

  const inputTokens = raw.inputTokens !== undefined ? (raw.inputTokens as number) : 0;
  const outputTokens = raw.outputTokens !== undefined ? (raw.outputTokens as number) : 0;
  const cachedReadTokens =
    raw.cachedReadTokens !== undefined ? (raw.cachedReadTokens as number) : 0;
  const cachedWriteTokens =
    raw.cachedWriteTokens !== undefined ? (raw.cachedWriteTokens as number) : 0;
  const thoughtTokens = raw.thoughtTokens !== undefined ? (raw.thoughtTokens as number) : 0;
  const totalTokens =
    raw.totalTokens !== undefined
      ? (raw.totalTokens as number)
      : inputTokens + outputTokens + thoughtTokens;

  return {
    ts,
    sessionId: raw.sessionId,
    modelId: raw.modelId,
    effort: raw.effort,
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
  };
}

/** Resolve effective total tokens for a turn, falling back when `totalTokens` is 0. */
function resolveTurnTokens(record: TurnStatRecord): number {
  return record.totalTokens > 0
    ? record.totalTokens
    : record.inputTokens + record.outputTokens + record.thoughtTokens;
}

function normalizeBaseModelId(modelId: string): string {
  return modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
}

function formatLocalDateKey(ts: number): string {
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

/**
 * Load Supergravity's own locally recorded turn stats from `stats.json`.
 * Missing, unreadable, or malformed files return `[]` without throwing.
 */
export function loadLocalStats(filePath: string = resolveStatsPath()): TurnStatRecord[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  if (raw.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const candidateList: unknown = Array.isArray(parsed)
    ? parsed
    : isPlainObject(parsed) && Array.isArray(parsed.turns)
      ? parsed.turns
      : null;
  if (!Array.isArray(candidateList)) {
    return [];
  }

  const turns: TurnStatRecord[] = [];
  for (const item of candidateList) {
    const sanitized = sanitizeTurnRecord(item);
    if (sanitized !== null) {
      turns.push(sanitized);
    }
  }
  return turns;
}

/**
 * Persist turn stats atomically (temp file + rename) with `0o700` dir and `0o600` file.
 */
export function saveLocalStats(
  turns: readonly TurnStatRecord[],
  filePath: string = resolveStatsPath(),
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const sanitized: TurnStatRecord[] = [];
  for (const item of turns) {
    const rec = sanitizeTurnRecord(item);
    if (rec !== null) {
      sanitized.push(rec);
    }
  }

  const tmpName = `.stats.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  const payload = `${JSON.stringify(sanitized)}\n`;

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
 * Create a file-backed stats store using read-merge-write so sibling processes
 * sharing `stats.json` preserve each other's recorded turns.
 */
export function createLocalStatsStore(
  filePath: string = resolveStatsPath(),
): LocalStatsStore {
  let currentTurns: readonly TurnStatRecord[] = loadLocalStats(filePath);
  const listeners = new Set<() => void>();

  return {
    getTurns(): readonly TurnStatRecord[] {
      return currentTurns;
    },
    recordTurn(record: TurnStatRecord): void {
      const sanitized = sanitizeTurnRecord(record);
      if (sanitized === null) {
        return;
      }
      const onDisk = loadLocalStats(filePath);
      const nextTurns: readonly TurnStatRecord[] = [...onDisk, sanitized];
      saveLocalStats(nextTurns, filePath);
      currentTurns = nextTurns;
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
  const baseModelId = normalizeBaseModelId(modelId);

  if (
    !baseModelId ||
    !normalizedTarget ||
    !normalizedDefault ||
    normalizedTarget === normalizedDefault
  ) {
    return null;
  }

  const targetMatches: TurnStatRecord[] = [];
  const defaultMatches: TurnStatRecord[] = [];

  for (const turn of turns) {
    if (normalizeBaseModelId(turn.modelId) !== baseModelId) {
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
  const ratioText = ratio.toFixed(1).replace(/\.0$/, "");
  const targetTurns = recentTarget.length;

  return {
    ratio,
    targetTurns,
    defaultLevel: normalizedDefault,
    formatted: `≈${ratioText}× vs ${normalizedDefault} · your last ${targetTurns} turns`,
  };
}
