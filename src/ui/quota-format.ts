import { quotaPoolForModel } from "../domain/models.js";
import type { QuotaBucket, QuotaErrorKind, QuotaGroup, QuotaViewState } from "../acp/quota.js";

export const QUOTA_STALE_MS = 10 * 60 * 1000;

const QUOTA_TOO_OLD_MESSAGE = "Quota needs agy 1.5.22 or newer. Run `agy update`.";

const ERROR_MESSAGES: Record<Exclude<QuotaErrorKind, "too_old">, string> = {
  auth: "Sign in by running `agy` in a terminal",
  timeout: "Timed out reading quota from agy",
  error: "Couldn't read quota from agy",
};

/** Countdown to a bucket reset; `null` or the epoch means the window has not started. */
export function formatResetTime(resetTime: string | null, now: number = Date.now()): string {
  if (resetTime === null) return "not started";
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target) || target <= 0) return "not started";
  const totalMinutes = Math.floor(Math.max(0, target - now) / 60_000);
  if (totalMinutes < 1) return "resets in <1m";
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `resets in ${days}d ${hours}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes}m`;
  return `resets in ${minutes}m`;
}

export function formatUpdatedAgo(fetchedAt: number, now: number = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - fetchedAt) / 60_000);
  return minutes < 1 ? "updated just now" : `updated ${minutes} min ago`;
}

export function formatBucketLabel(windowName: string, fallbackName?: string): string {
  if (windowName === "5h") return "5h";
  if (windowName === "weekly") return "Weekly";
  return fallbackName ?? windowName;
}

export function formatQuotaError(error: QuotaErrorKind): string {
  return error === "too_old" ? QUOTA_TOO_OLD_MESSAGE : ERROR_MESSAGES[error];
}

function pickBucket(group: QuotaGroup): QuotaBucket | null {
  const fiveHour = group.buckets.find((b) => b.window === "5h");
  const weekly = group.buckets.find((b) => b.window === "weekly");
  const base = fiveHour ?? weekly ?? group.buckets[0];
  if (!base) return null;
  return fiveHour && weekly && weekly.usedPercent > fiveHour.usedPercent ? weekly : base;
}

/** Usage bar cells for `% used`: any use shows one cell, anything under 100 leaves one empty. */
export function formatQuotaBar(usedPercent: number, width: number): { filled: string; empty: string } {
  const cells = Math.max(1, Math.floor(width));
  const pct = Number.isFinite(usedPercent) ? Math.min(100, Math.max(0, usedPercent)) : 0;
  let filled = Math.round((pct / 100) * cells);
  if (pct > 0 && filled === 0) filled = 1;
  if (pct < 100 && filled === cells) filled = cells - 1;
  return { filled: "█".repeat(filled), empty: "░".repeat(cells - filled) };
}

export function formatStatusLineQuota(
  state: QuotaViewState | null | undefined,
  options: { modelId?: string; now?: number } = {},
): { text: string; compactText?: string; percent: number; dim: boolean } | null {
  if (!state || !state.enabled || state.error === "too_old" || !state.snapshot) {
    return null;
  }
  const now = options.now ?? Date.now();
  const modelId = options.modelId ?? "";
  const groups = state.snapshot.groups;
  let target: QuotaGroup | undefined;
  const pool = quotaPoolForModel(modelId);
  if (pool === "third_party") {
    target = groups.find((g) => /claude|gpt|3p/i.test(g.name));
  } else if (pool === "gemini") {
    target = groups.find((g) => /gemini/i.test(g.name));
  }
  let picked = target ? pickBucket(target) : null;
  if (!picked) {
    for (const g of groups) {
      const p = pickBucket(g);
      if (p && (!picked || p.usedPercent > picked.usedPercent)) {
        picked = p;
        target = g;
      }
    }
  }
  if (!picked) return null;
  const pct = picked.usedPercent;
  const fiveHour = target?.buckets.find((b) => b.window === "5h");
  const weekly = target?.buckets.find((b) => b.window === "weekly");
  return {
    ...(fiveHour && weekly ? { compactText: `5h ${fiveHour.usedPercent}% · 7d ${weekly.usedPercent}%` } : {}),
    text: `${formatBucketLabel(picked.window, picked.name)} ${pct}% used`,
    percent: pct,
    dim: now - state.snapshot.fetchedAt > QUOTA_STALE_MS,
  };
}

export interface AgentsGeminiQuotaLine {
  text: string;
  percent: number;
  dim: boolean;
}

/** Compact Gemini-only quota indicator rendered above the Agents view draft bar. */
export function formatAgentsGeminiQuotaLine(
  state: QuotaViewState | null | undefined,
  now: number = Date.now(),
): AgentsGeminiQuotaLine | null {
  if (!state || state.error === "too_old") return null;
  if (!state.enabled) return { text: "Quota off · /quota on", percent: 0, dim: true };
  const snapshot = state.snapshot;
  const geminiGroup = snapshot?.groups.find((g) => /gemini/i.test(g.name));
  if (!snapshot || !geminiGroup) return null;

  const parts: string[] = [];
  const percents: number[] = [];
  for (const window of ["5h", "weekly"] as const) {
    const bucket = geminiGroup.buckets.find((b) => b.window === window);
    if (!bucket) continue;
    percents.push(bucket.usedPercent);
    parts.push(`${formatBucketLabel(window)} ${bucket.usedPercent}%`);
  }
  if (parts.length === 0) return null;

  const result: AgentsGeminiQuotaLine = {
    text: `Gemini · ${parts.join(" · ")} used`,
    percent: Math.max(...percents),
    dim: now - snapshot.fetchedAt > QUOTA_STALE_MS,
  };
  return result;
}
