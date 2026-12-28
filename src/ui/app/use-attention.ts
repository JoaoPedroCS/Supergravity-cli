import { useEffect, useMemo, useRef } from "react";
import type { BadgeSummary, SessionStatus } from "../../types/acp.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { BackgroundAttention } from "../Footer.js";

const BELL_COOLDOWN_MS = 5_000;

function needsUser(status: SessionStatus): boolean {
  return status === "waiting_approval" || status === "waiting_input";
}

function isUnseen(badge: BadgeSummary, activeHidden: boolean): boolean {
  return !badge.isActive || activeHidden;
}

export function useAttention(
  badges: readonly BadgeSummary[],
  notifications: boolean | undefined,
  activeHidden: boolean,
): BackgroundAttention {
  const attentionRef = useRef<BackgroundAttention>({ needsApproval: 0, needsInput: 0 });
  const attention = useMemo<BackgroundAttention>(() => {
    let needsApproval = 0;
    let needsInput = 0;
    for (const badge of badges) {
      if (!isUnseen(badge, activeHidden)) continue;
      if (badge.status === "waiting_approval") needsApproval += 1;
      else if (badge.status === "waiting_input" || badge.status === "error") needsInput += 1;
    }
    const prev = attentionRef.current;
    if (prev.needsApproval === needsApproval && prev.needsInput === needsInput) {
      return prev;
    }
    const next = { needsApproval, needsInput };
    attentionRef.current = next;
    return next;
  }, [badges, activeHidden]);

  const prevStatusRef = useRef<Map<string, SessionStatus>>(new Map());
  const lastBellAtRef = useRef(0);
  useEffect(() => {
    const prev = prevStatusRef.current;
    const next = new Map<string, SessionStatus>();
    let alert: BadgeSummary | null = null;
    for (const badge of badges) {
      next.set(badge.sessionId, badge.status);
      if (isUnseen(badge, activeHidden) && needsUser(badge.status) && prev.get(badge.sessionId) !== badge.status) {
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
