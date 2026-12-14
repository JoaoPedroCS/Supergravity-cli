import path from "node:path";
import type { CheckoutInfo } from "../acp/git-checkout.js";
import type { PersistedOpenSession } from "../store/local-open-sessions.js";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import type { BadgeSummary } from "../types/acp.js";
import { cleanTranscriptText, stripTerminalControls } from "../util/terminal-text.js";
import { resolveBadgeParentId, resolveBadgeRole } from "./AgentsSessionList.js";

/** Combine live session badges with unloaded persisted open sessions for Agents and chat sharing. */
export function mergeOpenSessionBadges(
  liveBadges: readonly BadgeSummary[],
  persistedSessions: readonly PersistedOpenSession[],
  localMeta: SessionLocalMetaMap,
  getCheckout: (cwd: string) => CheckoutInfo | undefined,
): BadgeSummary[] {
  if (persistedSessions.length === 0) {
    return liveBadges as BadgeSummary[];
  }
  const liveIds = new Set(liveBadges.map((b) => b.sessionId));
  const restored: BadgeSummary[] = [];
  for (const u of persistedSessions) {
    if (liveIds.has(u.sessionId)) continue;
    const meta = localMeta[u.sessionId];
    const checkout = getCheckout(u.cwd);
    restored.push({
      sessionId: u.sessionId,
      ...(u.title ? { title: u.title } : {}),
      ...(meta?.title ? { overrideTitle: meta.title } : {}),
      ...(u.firstPrompt ? { firstPrompt: u.firstPrompt } : {}),
      cwd: u.cwd,
      ...(checkout ? { checkout } : {}),
      status: "idle",
      badge: "Idle",
      isActive: false,
      ...(meta?.role ? { role: meta.role } : {}),
      ...(meta?.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    });
  }
  return restored.length === 0 ? (liveBadges as BadgeSummary[]) : [...liveBadges, ...restored];
}

/** What the Agents list shows beside a row: its branch (or commit) and whether it is shared. */
export interface CheckoutMark {
  shared: boolean;
  ref?: string;
}

export interface CheckoutSharing {
  marks: ReadonlyMap<string, CheckoutMark>;
  /** "Shares <folder> with N other sessions" for a shared row, else null. */
  describe(sessionId: string): string | null;
}

const samePath = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

/** Rows with the same key edit the same files; unknown and unavailable checkouts have none. */
export function checkoutKey(checkout: CheckoutInfo | undefined): string | null {
  if (checkout?.kind === "git") return `git:${samePath(checkout.toplevel)}`;
  if (checkout?.kind === "folder") return `dir:${samePath(checkout.cwd)}`;
  return null;
}

/** A checkout's branch, or its short commit when HEAD is detached; hidden marks spelled out. */
export function refLabel(checkout: CheckoutInfo | undefined): string | undefined {
  if (checkout?.kind !== "git") return undefined;
  const label = cleanTranscriptText(checkout.branch ?? checkout.head ?? "").trim();
  return label || undefined;
}

function folderLabel(checkout: CheckoutInfo): string {
  const folder = checkout.kind === "git" ? checkout.toplevel : checkout.cwd;
  return stripTerminalControls(path.basename(folder) || folder);
}

/**
 * Which rows share a checkout with another team. A Builder with a known parent belongs to
 * its Planner's team; every other session is a team of its own. A team sharing a checkout
 * with itself is not marked.
 */
export function computeCheckoutSharing(
  badges: readonly BadgeSummary[],
  localMeta?: SessionLocalMetaMap,
): CheckoutSharing {
  const teamOf = (badge: BadgeSummary): string => {
    const parent = resolveBadgeParentId(badge, localMeta);
    return resolveBadgeRole(badge, localMeta) === "builder" && parent ? parent : badge.sessionId;
  };
  const rowsByKey = new Map<string, BadgeSummary[]>();
  for (const badge of badges) {
    const key = checkoutKey(badge.checkout);
    if (key === null) continue;
    const rows = rowsByKey.get(key);
    if (rows) rows.push(badge);
    else rowsByKey.set(key, [badge]);
  }
  const marks = new Map<string, CheckoutMark>();
  const others = new Map<string, { count: number; folder: string }>();
  for (const badge of badges) {
    const key = checkoutKey(badge.checkout);
    const team = teamOf(badge);
    const outside = key === null ? 0 : rowsByKey.get(key)!.filter((row) => teamOf(row) !== team).length;
    const ref = refLabel(badge.checkout);
    marks.set(badge.sessionId, { shared: outside > 0, ...(ref ? { ref } : {}) });
    if (outside > 0) others.set(badge.sessionId, { count: outside, folder: folderLabel(badge.checkout!) });
  }
  return {
    marks,
    describe(sessionId) {
      const shared = others.get(sessionId);
      if (!shared) return null;
      return `Shares ${shared.folder} with ${shared.count} other ${shared.count === 1 ? "session" : "sessions"}`;
    },
  };
}
