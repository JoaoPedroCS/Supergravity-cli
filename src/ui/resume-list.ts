import { stripTerminalControls } from "../util/terminal-text.js";
import { cellWidth, graphemes, truncateCells } from "./text-layout.js";

export interface SortablePastSession {
  sessionId: string;
  cwd: string;
  title?: string;
  overrideTitle?: string;
  updatedAt?: string;
}

const BASE_SHORT_ID_LEN = 8;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

/** Parse an ISO/date `updatedAt` timestamp to epoch ms, or `null` when missing or invalid. */
export function parseUpdatedAtMs(updatedAt: string | undefined): number | null {
  if (!updatedAt) return null;
  const trimmed = updatedAt.trim();
  if (trimmed.length === 0) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

/** Deterministic code-unit comparison (locale-independent) for stable ID tie-breaking. */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Order past sessions by descending valid `updatedAt`, placing missing/invalid dates last,
 * and breaking all ties by stable ascending `sessionId`.
 */
export function sortPastSessions<T extends SortablePastSession>(sessions: readonly T[]): T[] {
  return sessions
    .map((session) => ({ session, updatedAtMs: parseUpdatedAtMs(session.updatedAt) }))
    .sort((a, b) => {
      if (a.updatedAtMs !== null && b.updatedAtMs !== null) {
        if (a.updatedAtMs !== b.updatedAtMs) {
          return b.updatedAtMs - a.updatedAtMs;
        }
      } else if (a.updatedAtMs !== null) {
        return -1;
      } else if (b.updatedAtMs !== null) {
        return 1;
      }
      return compareIds(a.session.sessionId, b.session.sessionId);
    })
    .map((entry) => entry.session);
}

/** Format a compact relative time for a valid timestamp, or `null` when unknown. */
export function formatRelativeTime(updatedAtMs: number | null, nowMs: number): string | null {
  if (updatedAtMs === null) return null;
  const diffMs = Math.max(0, nowMs - updatedAtMs);
  if (diffMs < MINUTE_MS) return "just now";
  if (diffMs < HOUR_MS) return `${Math.floor(diffMs / MINUTE_MS)}m ago`;
  if (diffMs < DAY_MS) return `${Math.floor(diffMs / HOUR_MS)}h ago`;
  if (diffMs < MONTH_MS) return `${Math.floor(diffMs / DAY_MS)}d ago`;
  if (diffMs < YEAR_MS) return `${Math.floor(diffMs / MONTH_MS)}mo ago`;
  return `${Math.floor(diffMs / YEAR_MS)}y ago`;
}

export interface DistinguishingIdInfo {
  /** Sanitized short ID widened past any prefix collision in the candidate set. */
  label: string;
  /** True when the ID was widened beyond the default short prefix due to a collision. */
  widened: boolean;
}

function longestCommonPrefixLength(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) {
    i += 1;
  }
  return i;
}

function compareCharArrays(a: readonly string[], b: readonly string[]): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    if (a[i]! !== b[i]!) {
      return a[i]! < b[i]! ? -1 : 1;
    }
  }
  return a.length - b.length;
}

/**
 * Compute sanitized, short distinguishing display IDs for every session in `sessionIds`.
 * Raw IDs are never mutated; colliding prefixes widen past the longest shared prefix.
 */
export function computeDistinguishingIds(
  sessionIds: readonly string[],
  minLen: number = BASE_SHORT_ID_LEN,
): Map<string, DistinguishingIdInfo> {
  const entries = sessionIds
    .map((raw) => ({
      raw,
      chars: graphemes(stripTerminalControls(raw)),
    }))
    .sort((a, b) => compareCharArrays(a.chars, b.chars) || compareIds(a.raw, b.raw));

  const result = new Map<string, DistinguishingIdInfo>();
  let prevLcp = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const current = entries[i]!;
    const nextLcp = i + 1 < entries.length ? longestCommonPrefixLength(current.chars, entries[i + 1]!.chars) : 0;
    const maxLcp = Math.max(prevLcp, nextLcp);
    const targetLen = Math.min(current.chars.length, Math.max(minLen, maxLcp + 1));
    result.set(current.raw, {
      label: current.chars.slice(0, targetLen).join(""),
      widened: maxLcp >= minLen,
    });
    prevLcp = nextLcp;
  }

  return result;
}

function takePrefixCells(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  let out = "";
  let cols = 0;
  for (const ch of graphemes(text)) {
    const w = cellWidth(ch);
    if (cols + w > maxCols) break;
    out += ch;
    cols += w;
  }
  return out;
}

function takeSuffixCells(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  const chars = graphemes(text);
  const kept: string[] = [];
  let cols = 0;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!;
    const w = cellWidth(ch);
    if (cols + w > maxCols) break;
    kept.push(ch);
    cols += w;
  }
  kept.reverse();
  return kept.join("");
}

/**
 * Fit a distinguishing ID into `maxCols`. When widened due to a prefix collision and
 * narrower than `maxCols`, keep the distinguishing tail visible via middle ellipsis.
 */
export function fitDistinguishingId(info: DistinguishingIdInfo, maxCols: number): string {
  if (maxCols <= 0 || info.label.length === 0) return "";
  if (cellWidth(info.label) <= maxCols) return info.label;
  if (!info.widened || maxCols <= 2) {
    return truncateCells(info.label, maxCols);
  }
  if (maxCols <= 4) {
    return `…${takeSuffixCells(info.label, maxCols - 1)}`;
  }
  const prefixCols = Math.min(3, Math.floor((maxCols - 1) / 3));
  const suffixCols = maxCols - 1 - prefixCols;
  return `${takePrefixCells(info.label, prefixCols)}…${takeSuffixCells(info.label, suffixCols)}`;
}

export interface ResumeRowLayout {
  titleText: string;
  /** Dim metadata string (without leading `"· "`), or empty when omitted. */
  metaText: string;
}

/**
 * Budget one `/resume` row across title, relative time, distinguishing ID, and cwd
 * so no row overflows `rowWidth` and narrow terminals keep title + distinguishing IDs.
 */
export function formatResumeRow(args: {
  title: string;
  pillPadding: number;
  relativeTime: string | null;
  idInfo: DistinguishingIdInfo;
  cwd: string;
  rowWidth: number;
}): ResumeRowLayout {
  const { title, pillPadding, relativeTime, idInfo, cwd, rowWidth } = args;
  const fullTitleCols = cellWidth(title) + pillPadding;
  const timeText = relativeTime ?? "";
  const timeCols = timeText ? cellWidth(timeText) : 0;
  const fullIdCols = cellWidth(idInfo.label);

  // Reserve a minimum title width so metadata cannot starve the title on narrow panes.
  const minTitleCols = Math.min(fullTitleCols, Math.max(6 + pillPadding, Math.floor(rowWidth * 0.35)));
  // Gap (1) + "· " prefix (2) precede the dim metadata column when present.
  const metaAvail = rowWidth - minTitleCols - 3;

  const parts: string[] = [];
  if (metaAvail >= 4 && (timeCols > 0 || fullIdCols > 0)) {
    const sepCols = timeCols > 0 && fullIdCols > 0 ? 3 : 0;
    if (timeCols + sepCols + fullIdCols <= metaAvail) {
      if (timeText) parts.push(timeText);
      if (idInfo.label) parts.push(idInfo.label);
    } else if (timeCols > 0 && fullIdCols > 0 && metaAvail >= timeCols + 3 + 4) {
      parts.push(timeText);
      const fittedId = fitDistinguishingId(idInfo, metaAvail - timeCols - 3);
      if (fittedId) parts.push(fittedId);
    } else if (fullIdCols > 0) {
      const fittedId = fitDistinguishingId(idInfo, metaAvail);
      if (fittedId) parts.push(fittedId);
    } else if (timeCols > 0 && timeCols <= metaAvail) {
      parts.push(timeText);
    }
  }

  let metaBody = parts.join(" · ");
  const metaTotalCols = metaBody ? cellWidth(metaBody) + 3 : 0;
  const titleBudget = Math.min(fullTitleCols, Math.max(1 + pillPadding, rowWidth - metaTotalCols));
  const titleText = truncateCells(title, Math.max(1, titleBudget - pillPadding));
  const actualTitleCols = cellWidth(titleText) + pillPadding;

  // Use any remaining space after the full title + time + ID for the folder path.
  const cwdBudget = rowWidth - actualTitleCols - metaTotalCols - 3;
  if (cwd && cwdBudget >= 4) {
    const cwdText = truncateCells(cwd, cwdBudget);
    if (cwdText) {
      metaBody = metaBody ? `${metaBody} · ${cwdText}` : cwdText;
    }
  }

  return { titleText, metaText: metaBody };
}
