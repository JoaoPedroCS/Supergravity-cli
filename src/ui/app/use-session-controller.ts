import { useEffect } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { WorkspaceRoot } from "../../domain/ids.js";
import type { LocalConfigPatch, OrchestratorConfig } from "../../store/local-config.js";
import type { LocalOpenSessionsStore } from "../../store/local-open-sessions.js";
import type { SessionStore } from "../../store/session-store.js";
import type { AcpClientLike } from "../App.js";
import { useBackgroundTaskNotices } from "./use-background-task-notices.js";
import { useOpenSessions } from "./use-open-sessions.js";
import { useQuotaAfterTurn } from "./use-quota-after-turn.js";
import { useSessionActions } from "./use-session-actions.js";
import {
  useActiveSessionActivity,
  useActiveSessionChrome,
  useActiveSessionTurnStatus,
  useBadges,
  useLocalMeta,
  useOrchestratorFooterStatus,
  useSessionCheckout,
  useSessionLocalMeta,
  useStoreAgentMeta,
} from "./use-store-snapshots.js";

export interface SessionControllerOptions {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  quotaManager: QuotaManager | undefined;
  openSessionsStore: LocalOpenSessionsStore | undefined;
  orchestratorConfig: OrchestratorConfig | undefined;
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
  orchestratorConfig,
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
  const badges = useBadges(store);
  const localMeta = useLocalMeta(store);
  const activeSessionId = chrome?.sessionId ?? null;
  const activeSessionCwd = chrome?.cwd;
  const branch = useSessionCheckout(store, activeSessionCwd);
  const activeMeta = useSessionLocalMeta(store, activeSessionId);
  const orchestratorStatus = useOrchestratorFooterStatus(store, client.orchestrator, orchestratorConfig, chrome);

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
    badges,
    localMeta,
    branch,
    activeMeta,
    orchestratorStatus,
    openSessions,
    actions,
  };
}
