import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { SessionStore } from "../../store/session-store.js";
import type { BadgeSummary, SessionStatus } from "../../types/acp.js";
import { wrapTmuxPassthrough } from "../../util/terminal-caps.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { BackgroundAttention } from "../Footer.js";

const BELL_COOLDOWN_MS = 5_000;
const EMPTY_ATTENTION: BackgroundAttention = { needsApproval: 0, needsInput: 0 };

function needsUser(status: SessionStatus): boolean {
  return status === "waiting_approval" || status === "waiting_input";
}

function isUnseen(badge: BadgeSummary, activeHidden: boolean): boolean {
  return !badge.isActive || activeHidden;
}

function computeBackgroundAttention(badges: readonly BadgeSummary[], activeHidden: boolean): BackgroundAttention {
  let needsApproval = 0;
  let needsInput = 0;
  for (const badge of badges) {
    if (!isUnseen(badge, activeHidden)) continue;
    if (badge.status === "waiting_approval") needsApproval += 1;
    else if (badge.status === "waiting_input" || badge.status === "error") needsInput += 1;
  }
  return { needsApproval, needsInput };
}

function processAttentionBell(
  badges: readonly BadgeSummary[],
  prevStatusRef: React.RefObject<Map<string, SessionStatus>>,
  lastBellAtRef: React.RefObject<number>,
  notifications: boolean | undefined,
  activeHidden: boolean,
): void {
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
  const osc9 = `\x1b]9;Supergravity: ${label} ${reason}\x07`;
  process.stdout.write(`\x07${wrapTmuxPassthrough(osc9)}`);
}

export function useAttention(
  store: SessionStore,
  notifications: boolean | undefined,
  activeHidden: boolean,
): BackgroundAttention {
  const attentionRef = useRef<BackgroundAttention>(EMPTY_ATTENTION);
  const subscribe = useCallback((listener: () => void) => store.subscribeBadges(listener), [store]);
  const getSnapshot = useCallback((): BackgroundAttention => {
    const next = computeBackgroundAttention(store.getBadgeSummaries(), activeHidden);
    const cached = attentionRef.current;
    if (cached.needsApproval === next.needsApproval && cached.needsInput === next.needsInput) {
      return cached;
    }
    attentionRef.current = next;
    return next;
  }, [store, activeHidden]);

  const attention = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const prevStatusRef = useRef<Map<string, SessionStatus>>(new Map());
  const lastBellAtRef = useRef(0);
  useEffect(() => {
    const check = () => {
      processAttentionBell(store.getBadgeSummaries(), prevStatusRef, lastBellAtRef, notifications, activeHidden);
    };
    check();
    return store.subscribeBadges(check);
  }, [store, notifications, activeHidden]);

  return attention;
}
