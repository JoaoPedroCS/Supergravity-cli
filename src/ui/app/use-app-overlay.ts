import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from "react";
import type { PromptImage } from "../../types/acp.js";
import type { CopyTarget } from "../copy-targets.js";
import type { Overlay } from "./overlay.js";
import type { OverlayHandlers } from "./OverlayHost.js";
import type { LocalConfigActions } from "./use-local-config.js";
import type { PromptSubmissionActions } from "./use-prompt-submission.js";
import type { useSessionActions } from "./use-session-actions.js";

export interface UseAppOverlayStateOptions {
  firstLaunch: boolean;
  activeSessionId: string | null;
  askingUser: boolean;
  setBannerError: (message: string | null) => void;
}

export interface AppOverlayState {
  overlay: Overlay | null;
  setOverlay: Dispatch<SetStateAction<Overlay | null>>;
  closeOverlay: () => void;
  closeOverlayKeepBanner: () => void;
  openDefaultModelPicker: () => void;
  reopenConfigSettings: () => void;
  handleOpenSwitcher: () => void;
}

export function useAppOverlayState({
  firstLaunch,
  activeSessionId,
  askingUser,
  setBannerError,
}: UseAppOverlayStateOptions): AppOverlayState {
  const [overlay, setOverlay] = useState<Overlay | null>(firstLaunch ? { kind: "setup", firstLaunch } : null);

  // The tool viewer yields to a permission or a question (they stay pending) and to another session.
  const viewedSessionId = overlay?.kind === "tool_view" ? overlay.target.sessionId : null;
  useEffect(() => {
    if (viewedSessionId !== null && (askingUser || viewedSessionId !== activeSessionId)) {
      setOverlay((current) => (current?.kind === "tool_view" ? null : current));
    }
  }, [viewedSessionId, askingUser, activeSessionId]);

  useEffect(() => {
    if (!activeSessionId) {
      // The Sessions overlay is the way back to a session, so it stays open.
      setOverlay((current) => (current?.kind === "sessions" || current?.kind === "setup" ? current : null));
    }
  }, [activeSessionId]);

  const closeOverlay = useCallback(() => {
    setBannerError(null);
    setOverlay(null);
  }, [setBannerError]);

  const closeOverlayKeepBanner = useCallback(() => setOverlay(null), []);

  const openDefaultModelPicker = useCallback(() => {
    setBannerError(null);
    setOverlay({ kind: "default_model_picker" });
  }, [setBannerError]);

  const reopenConfigSettings = useCallback(() => {
    setOverlay({ kind: "settings", tab: "config" });
  }, []);

  const handleOpenSwitcher = useCallback(() => {
    setBannerError(null);
    setOverlay({ kind: "sessions", focus: "open" });
  }, [setBannerError]);

  return {
    overlay,
    setOverlay,
    closeOverlay,
    closeOverlayKeepBanner,
    openDefaultModelPicker,
    reopenConfigSettings,
    handleOpenSwitcher,
  };
}

export interface UseOverlayHandlersOptions {
  closeOverlay: () => void;
  openDefaultModelPicker: () => void;
  reopenConfigSettings: () => void;
  setOverlay: Dispatch<SetStateAction<Overlay | null>>;
  setBannerError: (message: string | null) => void;
  actions: ReturnType<typeof useSessionActions>;
  config: LocalConfigActions;
  submission: PromptSubmissionActions;
  restorePrompt: (text: string, images?: PromptImage[]) => void;
  handleCopyTarget: (target: CopyTarget) => void;
  bumpHistoryRevision: () => void;
}

export function useOverlayHandlers({
  closeOverlay,
  openDefaultModelPicker,
  reopenConfigSettings,
  setOverlay,
  setBannerError,
  actions,
  config,
  submission,
  restorePrompt,
  handleCopyTarget,
  bumpHistoryRevision,
}: UseOverlayHandlersOptions): OverlayHandlers {
  return useMemo<OverlayHandlers>(
    () => ({
      onClose: closeOverlay,
      onSelectModelAndEffort: actions.selectModelAndEffort,
      onSelectCustomOrchestrator: actions.selectCustomOrchestrator,
      onOpenSetup: () => setOverlay({ kind: "setup", firstLaunch: false }),
      onOpenDefaultModelPicker: openDefaultModelPicker,
      onSelectDefaultModel: actions.selectDefaultModel,
      onSelectDefaultCustomOrchestrator: actions.selectDefaultCustomOrchestrator,
      onSelectNewSessionCustomOrchestrator: actions.selectNewSessionCustomOrchestrator,
      onCloseDefaultModelPicker: reopenConfigSettings,
      onSelectConfig: actions.selectConfig,
      onSelectColor: actions.selectColor,
      onSelectEffort: actions.selectEffort,
      onUpdateConfig: config.updateConfig,
      onRefreshQuota: config.refreshQuota,
      onError: setBannerError,
      onLogoutResult: setBannerError,
      onRestorePrompt: restorePrompt,
      onCopyTarget: handleCopyTarget,
      onConfirmInit: submission.sendInitPrompt,
      onConfirmRestart: submission.restartBackend,
      onSessionlessSlash: submission.runSessionlessSlash,
      onHistoryRecorded: bumpHistoryRevision,
      onNavigateToolView: (target) => setOverlay({ kind: "tool_view", target }),
    }),
    [
      closeOverlay,
      actions.selectModelAndEffort,
      actions.selectCustomOrchestrator,
      openDefaultModelPicker,
      actions.selectDefaultModel,
      actions.selectDefaultCustomOrchestrator,
      actions.selectNewSessionCustomOrchestrator,
      reopenConfigSettings,
      actions.selectConfig,
      actions.selectColor,
      actions.selectEffort,
      config.updateConfig,
      config.refreshQuota,
      setBannerError,
      restorePrompt,
      handleCopyTarget,
      submission.sendInitPrompt,
      submission.restartBackend,
      submission.runSessionlessSlash,
      bumpHistoryRevision,
      setOverlay,
    ],
  );
}
