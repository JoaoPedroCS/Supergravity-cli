import {
  formatLocalDateKey,
  type DailyActivityPoint,
} from "../../store/local-stats.js";

export function intensityGlyph(tokens: number, maxTokens: number): string {
  if (tokens <= 0 || maxTokens <= 0) {
    return "·";
  }
  const ratio = tokens / maxTokens;
  if (ratio <= 0.25) return "░";
  if (ratio <= 0.5) return "▒";
  if (ratio <= 0.75) return "▓";
  return "█";
}

export function buildHeatmapGrid(
  heatmap: readonly DailyActivityPoint[],
  maxWeeks: number,
  rowsCount: 7 | 1,
  now: number = Date.now(),
): string[] {
  const byDate = new Map<string, number>();
  let maxDayTokens = 0;
  for (const pt of heatmap) {
    byDate.set(pt.dateKey, pt.tokens);
    if (pt.tokens > maxDayTokens) {
      maxDayTokens = pt.tokens;
    }
  }

  const dateCursor = new Date(now);
  dateCursor.setHours(12, 0, 0, 0);
  const todayNoon = dateCursor.getTime();
  const todayDay = dateCursor.getDate();
  const todayDow = dateCursor.getDay();
  const safeWeeks = Math.max(1, Math.min(53, Math.floor(maxWeeks)));
  const totalDaysBeforeToday = (safeWeeks - 1) * 7 + todayDow;

  if (rowsCount === 1) {
    const weekTotals: number[] = [];
    let maxWeekTokens = 0;
    for (let col = 0; col < safeWeeks; col += 1) {
      let sum = 0;
      for (let dow = 0; dow < 7; dow += 1) {
        const offset = -totalDaysBeforeToday + col * 7 + dow;
        if (offset > 0) continue;
        dateCursor.setTime(todayNoon);
        dateCursor.setDate(todayDay + offset);
        sum += byDate.get(formatLocalDateKey(dateCursor.getTime())) ?? 0;
      }
      weekTotals.push(sum);
      if (sum > maxWeekTokens) {
        maxWeekTokens = sum;
      }
    }
    return [
      weekTotals.map((t) => intensityGlyph(t, maxWeekTokens)).join(""),
    ];
  }

  const rows: string[] = [];
  for (let dow = 0; dow < 7; dow += 1) {
    let line = "";
    for (let col = 0; col < safeWeeks; col += 1) {
      const offset = -totalDaysBeforeToday + col * 7 + dow;
      if (offset > 0) {
        line += " ";
        continue;
      }
      dateCursor.setTime(todayNoon);
      dateCursor.setDate(todayDay + offset);
      const tokens = byDate.get(formatLocalDateKey(dateCursor.getTime())) ?? 0;
      line += intensityGlyph(tokens, maxDayTokens);
    }
    rows.push(line);
  }
  return rows;
}
