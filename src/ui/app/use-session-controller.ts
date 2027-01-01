import { useEffect } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { SessionId, WorkspaceRoot } from "../../domain/ids.js";
import type { LocalConfigPatch } from "../../store/local-config.js";
import type { LocalOpenSessionsStore } from "../../store/local-open-sessions.js";
import type { SessionStore } from "../../store/session-store.js";
import type { AcpClientLike } from "../App.js";
import type { SessionSwitchRequest } from "../prompt-key-router.js";
import { useBackgroundTaskNotices } from "./use-background-task-notices.js";
import { useOpenSessions } from "./use-open-sessions.js";
import { useQuotaAfterTurn } from "./use-quota-after-turn.js";
import { useSessionActions } from "./use-session-actions.js";
import {
  useActiveSessionActivity,
  useActiveSessionChrome,
  useActiveSessionTurnStatus,
  useSessionCheckout,
  useSessionLocalMeta,
  useStoreAgentMeta,
} from "./use-store-snapshots.js";

export function resolveSessionSwitchTarget(store: SessionStore, request: SessionSwitchRequest): SessionId | null {
  const activeId = store.getActiveSessionId();
  if (request.kind === "slot") {
    const target = store.getBadgeSummaries()[request.index]?.sessionId ?? null;
    return target && target !== activeId ? target : null;
  }
  if (request.kind === "previous") {
    const prev = store.getPreviousSessionId();
    return prev && prev !== activeId ? prev : null;
  }
  const badges = store.getBadgeSummaries();
  if (badges.length === 0) {
    return null;
  }
  const activeIdx = activeId === null ? -1 : badges.findIndex((badge) => badge.sessionId === activeId);
  let fallbackInputOrError: SessionId | null = null;
  for (let offset = 1; offset <= badges.length; offset += 1) {
    const badge = badges[(activeIdx + offset) % badges.length];
    if (!badge || badge.sessionId === activeId) continue;
    if (badge.status === "waiting_approval") {
      return badge.sessionId;
    }
    if (fallbackInputOrError === null && (badge.status === "waiting_input" || badge.status === "error")) {
      fallbackInputOrError = badge.sessionId;
    }
  }
  return fallbackInputOrError;
}

export interface SessionControllerOptions {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  quotaManager: QuotaManager | undefined;
  openSessionsStore: LocalOpenSessionsStore | undefined;
  setBannerError: (message: string | null) => void;
  closeOverlayKeepBanner: () => void;
  updateConfig: (patch: LocalConfigPatch) => void;
  showStatusNotice: (message: string) => void;
  reopenConfigSettings: () => void;
}

export function useSessionController({
  store,
  client,
  workspaceRoot,
  quotaManager,
  openSessionsStore,
  setBannerError,
  closeOverlayKeepBanner,
  updateConfig,
  showStatusNotice,
  reopenConfigSettings,
}: SessionControllerOptions) {
  const chrome = useActiveSessionChrome(store);
  const agentMeta = useStoreAgentMeta(store);
  const turnStatus = useActiveSessionTurnStatus(store);
  const activity = useActiveSessionActivity(store, client.orchestrator);
  const activeSessionId = chrome?.sessionId ?? null;
  const activeSessionCwd = chrome?.cwd;
  const branch = useSessionCheckout(store, activeSessionCwd);
  const activeMeta = useSessionLocalMeta(store, activeSessionId);

  useEffect(() => {
    if (activeSessionId && activeSessionCwd) {
      store.refreshCheckout(activeSessionCwd);
    }
  }, [store, activeSessionId, activeSessionCwd]);

  useQuotaAfterTurn(chrome, quotaManager);
  useBackgroundTaskNotices(store, client.orchestrator);

  const hasPersistable = Boolean(turnStatus?.hasMessages || chrome?.firstPrompt !== undefined);
  const activeSyncKey = chrome
    ? `${chrome.sessionId}\0${chrome.cwd}\0${chrome.title ?? ""}\0${chrome.firstPrompt ?? ""}\0${chrome.modelId}\0${chrome.thoughtLevel ?? ""}\0${chrome.modeId ?? ""}\0${hasPersistable ? "1" : "0"}`
    : "";

  const openSessions = useOpenSessions({
    store,
    ...(openSessionsStore ? { openSessionsStore } : {}),
    workspaceRoot,
    activeSyncKey,
  });

  const actions = useSessionActions({
    client,
    store,
    setBannerError,
    closeOverlay: closeOverlayKeepBanner,
    updateConfig,
    showStatusNotice,
    reopenConfigSettings,
  });

  return {
    chrome,
    agentMeta,
    turnStatus,
    activity,
    branch,
    activeMeta,
    openSessions,
    actions,
  };
}
