import { useEffect, useMemo, useRef } from "react";
import type { BadgeSummary, SessionStatus } from "../../types/acp.js";
import type { BackgroundAttention } from "../Footer.js";
import { stripTerminalControls } from "../../util/terminal-text.js";

const BELL_COOLDOWN_MS = 5_000;

function needsUser(status: SessionStatus): boolean {
  return status === "waiting_approval" || status === "waiting_input";
}

/**
 * Footer attention counts for sessions the user cannot see, plus a rate-limited
 * terminal bell when one of them starts waiting on the user. The active session
 * counts too while an overlay covers it.
 */
export function useAttention(
  badges: readonly BadgeSummary[],
  notifications: boolean | undefined,
  activeHidden: boolean,
): BackgroundAttention {
  const unseen = (badge: BadgeSummary) => !badge.isActive || activeHidden;
  const attention = useMemo<BackgroundAttention>(() => {
    let needsApproval = 0;
    let needsInput = 0;
    for (const badge of badges) {
      if (!unseen(badge)) continue;
      if (badge.status === "waiting_approval") needsApproval += 1;
      else if (badge.status === "waiting_input" || badge.status === "error") needsInput += 1;
    }
    return { needsApproval, needsInput };
  }, [badges, activeHidden]);

  const prevStatusRef = useRef<Map<string, SessionStatus>>(new Map());
  const lastBellAtRef = useRef(0);
  useEffect(() => {
    const prev = prevStatusRef.current;
    const next = new Map<string, SessionStatus>();
    let alert: BadgeSummary | null = null;
    for (const badge of badges) {
      next.set(badge.sessionId, badge.status);
      if (unseen(badge) && needsUser(badge.status) && prev.get(badge.sessionId) !== badge.status) {
        alert = badge;
      }
    }
    prevStatusRef.current = next;
    if (!alert || notifications === false || !process.stdout.isTTY) {
      return;
    }
    const now = Date.now();
    if (now - lastBellAtRef.current < BELL_COOLDOWN_MS) {
      return;
    }
    lastBellAtRef.current = now;
    const label =
      stripTerminalControls(alert.overrideTitle ?? "") ||
      stripTerminalControls(alert.title ?? "") ||
      "Background session";
    const reason = alert.status === "waiting_approval" ? "needs approval" : "needs input";
    process.stdout.write(`\x07\x1b]9;Supergravity: ${label} ${reason}\x07`);
  }, [badges, notifications, activeHidden]);

  return attention;
}
