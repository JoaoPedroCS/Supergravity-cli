import { quotaPoolForModel } from "../domain/models.js";
import { severityColor } from "./token-format.js";
import type {
  QuotaBucket,
  QuotaErrorKind,
  QuotaGroup,
  QuotaViewState,
} from "../acp/quota.js";

export const QUOTA_STALE_MS = 10 * 60 * 1000;

const QUOTA_OFF_MESSAGE = "Quota is off. Run /quota on to turn it on.";
const QUOTA_TOO_OLD_MESSAGE = "Quota needs agy 1.5.22 or newer. Run `agy update`.";

const ERROR_MESSAGES: Record<Exclude<QuotaErrorKind, "too_old">, string> = {
  auth: "Sign in by running `agy` in a terminal",
  timeout: "Timed out reading quota from agy",
  error: "Couldn't read quota from agy",
};

/** Countdown to a bucket reset; `null` or the epoch means the window has not started. */
export function formatResetTime(
  resetTime: string | null,
  now: number = Date.now(),
): string {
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

function bucketLabel(bucket: QuotaBucket): string {
  if (bucket.window === "5h") return "5h";
  if (bucket.window === "weekly") return "Weekly";
  return bucket.name ?? bucket.window;
}

function errorMessage(error: QuotaErrorKind): string {
  return error === "too_old" ? QUOTA_TOO_OLD_MESSAGE : ERROR_MESSAGES[error];
}

export function formatQuotaReport(
  state: QuotaViewState,
  now: number = Date.now(),
): string {
  if (!state.enabled) return QUOTA_OFF_MESSAGE;
  if (state.error === "too_old") return QUOTA_TOO_OLD_MESSAGE;
  if (state.snapshot) {
    const lines: string[] = [];
    for (const group of state.snapshot.groups) {
      lines.push(group.name);
      for (const bucket of group.buckets) {
        lines.push(
          `  ${bucketLabel(bucket)}: ${bucket.usedPercent}% used (${formatResetTime(bucket.resetTime, now)})`,
        );
      }
    }
    lines.push(formatUpdatedAgo(state.snapshot.fetchedAt, now));
    if (state.error) lines.push(`Last refresh failed: ${errorMessage(state.error)}`);
    return lines.join("\n");
  }
  if (state.loading) return "Checking account quota...";
  if (state.error) return errorMessage(state.error);
  return "Quota not loaded yet. Run /quota refresh.";
}

function shortGroupName(name: string): string {
  if (/gemini/i.test(name)) return "Gem";
  if (/claude|gpt|3p/i.test(name)) return "Claude";
  return name.trim().split(/\s+/)[0] || name;
}

function pickBucket(group: QuotaGroup): { bucket: QuotaBucket; weekly: boolean } | null {
  const fiveHour = group.buckets.find((b) => b.window === "5h");
  const weekly = group.buckets.find((b) => b.window === "weekly");
  const base = fiveHour ?? weekly ?? group.buckets[0];
  if (!base) return null;
  if (fiveHour && weekly && weekly.usedPercent > fiveHour.usedPercent) {
    return { bucket: weekly, weekly: true };
  }
  return { bucket: base, weekly: base.window === "weekly" };
}

/** Usage bar cells for `% used`: any use shows one cell, anything under 100 leaves one empty. */
export function formatQuotaBar(
  usedPercent: number,
  width: number,
): { filled: string; empty: string } {
  const cells = Math.max(1, Math.floor(width));
  const pct = Number.isFinite(usedPercent) ? Math.min(100, Math.max(0, usedPercent)) : 0;
  let filled = Math.round((pct / 100) * cells);
  if (pct > 0 && filled === 0) filled = 1;
  if (pct < 100 && filled === cells) filled = cells - 1;
  return { filled: "█".repeat(filled), empty: "░".repeat(cells - filled) };
}

export function formatQuotaRing(usedPercent: number): "○" | "◔" | "◑" | "◕" | "●" {
  const pct = Math.min(100, Math.max(0, usedPercent));
  if (pct <= 0) return "○";
  if (pct <= 37) return "◔";
  if (pct <= 62) return "◑";
  if (pct <= 94) return "◕";
  return "●";
}

export function formatStatusLineQuota(
  state: QuotaViewState | null | undefined,
  options: { modelId?: string; now?: number } = {},
): { text: string; color?: "yellow" | "red"; dim: boolean } | null {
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
  let group = target;
  if (!picked) {
    group = undefined;
    for (const g of groups) {
      const p = pickBucket(g);
      if (p && (!picked || p.bucket.usedPercent > picked.bucket.usedPercent)) {
        picked = p;
        group = g;
      }
    }
  }
  if (!picked || !group) return null;
  const pct = picked.bucket.usedPercent;
  const result: { text: string; color?: "yellow" | "red"; dim: boolean } = {
    text: `${formatQuotaRing(pct)} ${shortGroupName(group.name)} ${pct}%${picked.weekly ? " (wk)" : ""}`,
    dim: now - state.snapshot.fetchedAt > QUOTA_STALE_MS,
  };
  const color = severityColor(pct);
  if (color) result.color = color;
  return result;
}

/** One-line summary of every quota group for the Agents view; `% used` only. */
export function formatQuotaSummaryLine(
  state: QuotaViewState | null | undefined,
  now: number = Date.now(),
): { text: string; color?: "yellow" | "red"; dim: boolean } | null {
  if (!state || state.error === "too_old") return null;
  if (!state.enabled) return { text: "Quota off · /quota on", dim: true };
  if (!state.snapshot) return null;
  const parts: string[] = [];
  let worst = -1;
  for (const group of state.snapshot.groups) {
    const picked = pickBucket(group);
    if (!picked) continue;
    const pct = picked.bucket.usedPercent;
    worst = Math.max(worst, pct);
    parts.push(
      `${formatQuotaRing(pct)} ${shortGroupName(group.name)} ${pct}% used${picked.weekly ? " (wk)" : ""}`,
    );
  }
  if (parts.length === 0) return null;
  const result: { text: string; color?: "yellow" | "red"; dim: boolean } = {
    text: parts.join(" · "),
    dim: now - state.snapshot.fetchedAt > QUOTA_STALE_MS,
  };
  const color = severityColor(worst);
  if (color) result.color = color;
  return result;
}

export interface AgentsGeminiQuotaLine {
  text: string;
  color?: "yellow" | "red";
  dim: boolean;
}

/** Compact Gemini-only quota indicator rendered above the Agents view draft bar. */
export function formatAgentsGeminiQuotaLine(
  state: QuotaViewState | null | undefined,
  now: number = Date.now(),
): AgentsGeminiQuotaLine | null {
  if (!state || state.error === "too_old") return null;
  if (!state.enabled) return { text: "Quota off · /quota on", dim: true };
  const snapshot = state.snapshot;
  const geminiGroup = snapshot?.groups.find((g) => /gemini/i.test(g.name));
  if (!snapshot || !geminiGroup) return null;

  const sessionBucket = geminiGroup.buckets.find((b) => b.window === "5h");
  const weeklyBucket = geminiGroup.buckets.find((b) => b.window === "weekly");
  const parts: string[] = [];
  const percents: number[] = [];
  if (sessionBucket) {
    percents.push(sessionBucket.usedPercent);
    parts.push(`${formatQuotaRing(sessionBucket.usedPercent)} Session ${sessionBucket.usedPercent}%`);
  }
  if (weeklyBucket) {
    percents.push(weeklyBucket.usedPercent);
    parts.push(`${formatQuotaRing(weeklyBucket.usedPercent)} Weekly ${weeklyBucket.usedPercent}%`);
  }
  if (parts.length === 0) return null;

  const result: AgentsGeminiQuotaLine = {
    text: `Gemini · ${parts.join(" · ")}`,
    dim: now - snapshot.fetchedAt > QUOTA_STALE_MS,
  };
  const color = severityColor(Math.max(...percents));
  if (color) result.color = color;
  return result;
}
