import { baseModelId } from "../domain/models.js";
import { resolveTurnTokens } from "../acp/usage.js";
import type { TurnStatRecord } from "./local-stats.js";

export type StatsRange = "all" | "7d" | "30d";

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
  targetCount: number;
  defaultCount: number;
  defaultLevel: string;
}

export const MIN_TURNS_FOR_EFFORT_MULTIPLIER = 5;

const MAX_EFFORT_SAMPLE_TURNS = 20;
const YEAR_HEATMAP_DAYS = 365;
const MS_PER_DAY = 86_400_000;

function formatDateParts(year: number, monthIndex: number, day: number): string {
  const month = String(monthIndex + 1).padStart(2, "0");
  const dayText = String(day).padStart(2, "0");
  return `${year}-${month}-${dayText}`;
}

export function formatLocalDateKey(ts: number): string {
  const d = new Date(ts);
  return formatDateParts(d.getFullYear(), d.getMonth(), d.getDate());
}

function computeStreaks(
  sortedDays: readonly number[],
  todayDay: number,
): { currentStreakDays: number; longestStreakDays: number } {
  if (sortedDays.length === 0) {
    return { currentStreakDays: 0, longestStreakDays: 0 };
  }

  let longestStreakDays = 1;
  let run = 1;
  for (let i = 1; i < sortedDays.length; i += 1) {
    if (sortedDays[i]! === sortedDays[i - 1]! + 1) {
      run += 1;
      if (run > longestStreakDays) {
        longestStreakDays = run;
      }
    } else {
      run = 1;
    }
  }

  let idx = sortedDays.length - 1;
  while (idx >= 0 && sortedDays[idx]! > todayDay) {
    idx -= 1;
  }
  if (idx < 0 || (sortedDays[idx] !== todayDay && sortedDays[idx] !== todayDay - 1)) {
    return { currentStreakDays: 0, longestStreakDays };
  }

  let currentStreakDays = 1;
  while (idx > 0 && sortedDays[idx - 1]! === sortedDays[idx]! - 1) {
    currentStreakDays += 1;
    idx -= 1;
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
  const nowDate = new Date(now);
  const todayY = nowDate.getFullYear();
  const todayM = nowDate.getMonth();
  const todayD = nowDate.getDate();
  const todayDay = Date.UTC(todayY, todayM, todayD) / MS_PER_DAY;
  const yearStartDay = todayDay - (YEAR_HEATMAP_DAYS - 1);
  const yearStartTs = new Date(todayY, todayM, todayD - (YEAR_HEATMAP_DAYS - 1), 0, 0, 0, 0).getTime();
  const todayEndTs = new Date(todayY, todayM, todayD + 1, 0, 0, 0, 0).getTime();
  const rangeStartDay =
    range === "7d" ? todayDay - 6 : range === "30d" ? todayDay - 29 : null;

  const heatmapBuckets = new Map<number, DailyActivityPoint>();
  const rangedDays = new Set<number>();
  const sessionIds = new Set<string>();
  const modelTotals = new Map<string, { totalTokens: number; turns: number }>();

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedReadTokens = 0;
  let cachedWriteTokens = 0;
  let thoughtTokens = 0;
  let rangedTurnCount = 0;

  let cachedDayStart = NaN;
  let cachedDayEnd = NaN;
  let cachedDayIdx = 0;
  let cachedDateKey = "";

  for (const turn of turns) {
    const ts = turn.ts;
    if (rangeStartDay !== null && (ts < yearStartTs || ts >= todayEndTs)) {
      continue;
    }

    if (!(ts >= cachedDayStart && ts < cachedDayEnd)) {
      const d = new Date(ts);
      const y = d.getFullYear();
      const m = d.getMonth();
      const day = d.getDate();
      cachedDayIdx = Date.UTC(y, m, day) / MS_PER_DAY;
      cachedDayStart = new Date(y, m, day, 0, 0, 0, 0).getTime();
      cachedDayEnd = new Date(y, m, day + 1, 0, 0, 0, 0).getTime();
      cachedDateKey = formatDateParts(y, m, day);
    }

    const dayIdx = cachedDayIdx;
    const turnTotal = resolveTurnTokens(turn);

    if (dayIdx >= yearStartDay && dayIdx <= todayDay) {
      const existingDay = heatmapBuckets.get(dayIdx);
      if (existingDay) {
        existingDay.tokens += turnTotal;
        existingDay.turns += 1;
      } else {
        heatmapBuckets.set(dayIdx, {
          dateKey: cachedDateKey,
          tokens: turnTotal,
          turns: 1,
        });
      }
    }

    if (rangeStartDay !== null && (dayIdx < rangeStartDay || dayIdx > todayDay)) {
      continue;
    }

    rangedTurnCount += 1;
    totalTokens += turnTotal;
    inputTokens += turn.inputTokens;
    outputTokens += turn.outputTokens;
    cachedReadTokens += turn.cachedReadTokens;
    cachedWriteTokens += turn.cachedWriteTokens;
    thoughtTokens += turn.thoughtTokens;
    rangedDays.add(dayIdx);
    sessionIds.add(turn.sessionId);

    const existingModel = modelTotals.get(turn.modelId);
    if (existingModel) {
      existingModel.totalTokens += turnTotal;
      existingModel.turns += 1;
    } else {
      modelTotals.set(turn.modelId, { totalTokens: turnTotal, turns: 1 });
    }
  }

  const heatmap: DailyActivityPoint[] = [...heatmapBuckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, point]) => point);

  const sortedDays = [...rangedDays].sort((a, b) => a - b);
  const { currentStreakDays, longestStreakDays } = computeStreaks(sortedDays, todayDay);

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
        : sortedDays.length === 0
          ? 1
          : Math.max(
              1,
              (sortedDays[sortedDays.length - 1]! > todayDay
                ? sortedDays[sortedDays.length - 1]!
                : todayDay) -
                sortedDays[0]! +
                1,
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
    activeDays: sortedDays.length,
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

  let targetSum = 0;
  let targetCount = 0;
  let defaultSum = 0;
  let defaultCount = 0;

  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (baseModelId(turn.modelId) !== targetBaseId) {
      continue;
    }
    const effort = turn.effort.trim().toLowerCase();
    if (effort === normalizedTarget && targetCount < MAX_EFFORT_SAMPLE_TURNS) {
      targetSum += resolveTurnTokens(turn);
      targetCount += 1;
      if (targetCount === MAX_EFFORT_SAMPLE_TURNS && defaultCount === MAX_EFFORT_SAMPLE_TURNS) {
        break;
      }
    } else if (effort === normalizedDefault && defaultCount < MAX_EFFORT_SAMPLE_TURNS) {
      defaultSum += resolveTurnTokens(turn);
      defaultCount += 1;
      if (targetCount === MAX_EFFORT_SAMPLE_TURNS && defaultCount === MAX_EFFORT_SAMPLE_TURNS) {
        break;
      }
    }
  }

  if (
    targetCount < MIN_TURNS_FOR_EFFORT_MULTIPLIER ||
    defaultCount < MIN_TURNS_FOR_EFFORT_MULTIPLIER
  ) {
    return null;
  }

  const targetMean = targetSum / targetCount;
  const defaultMean = defaultSum / defaultCount;
  if (!(defaultMean > 0) || !Number.isFinite(targetMean)) {
    return null;
  }

  const ratio = targetMean / defaultMean;
  if (!Number.isFinite(ratio) || !(ratio > 0)) {
    return null;
  }

  return {
    ratio,
    targetCount,
    defaultCount,
    defaultLevel: normalizedDefault,
  };
}
