import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { PromptImage } from "../../types/acp.js";
import type { CopyTarget } from "../copy-targets.js";
import { useChunkSafeState } from "../use-chunk-safe-state.js";
import {
  createInitialInteractionState,
  deriveInteractionOwner,
  type EffectValidationTarget,
  type InteractionEvent,
  type InteractionFacts,
  type InteractionOwner,
  type InteractionState,
  isEffectStampCurrent,
  transitionInteraction,
  type UiEffect,
} from "./interaction-state.js";
import type { OverlayHandlers } from "./OverlayHost.js";
import type { Overlay } from "./overlay.js";
import type { LocalConfigActions } from "./use-local-config.js";
import type { PromptSubmissionActions } from "./use-prompt-submission.js";
import type { useSessionActions } from "./use-session-actions.js";

export interface InteractionEffectHandlers {
  clearBannerError: () => void;
  showNotice: (message: string) => void;
  captureScroll: (query: string) => void;
  restoreScroll: () => void;
  closeSearch: () => void;
  stopLocalCommand: (sessionId: SessionId) => void;
  cancelTurn: () => void;
  cancelBackgroundTasks: () => void;
  resolvePermission: (optionId: string) => void;
  cancelPermission: () => void;
  submitAskQuestion: (answerText: string) => void;
  dismissAskQuestion: () => void;
}

export interface UseAppOverlayStateOptions {
  firstLaunch: boolean;
  activeSessionId: SessionId | null;
  readLiveFacts: () => InteractionFacts;
}

export interface AppOverlayState {
  interactionState: InteractionState;
  readInteractionState: () => InteractionState;
  readOwner: () => InteractionOwner;
  dispatch: (event: InteractionEvent) => readonly UiEffect[];
  setEffectHandlers: (handlers: InteractionEffectHandlers) => void;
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
  readLiveFacts,
}: UseAppOverlayStateOptions): AppOverlayState {
  const [interactionState, readInteractionState, setInteractionState] = useChunkSafeState<InteractionState>(() =>
    createInitialInteractionState({ firstLaunch, sessionId: activeSessionId }),
  );
  const mountedRef = useRef(true);
  const readLiveFactsRef = useRef(readLiveFacts);
  readLiveFactsRef.current = readLiveFacts;
  const handlersRef = useRef<InteractionEffectHandlers | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setEffectHandlers = useCallback((handlers: InteractionEffectHandlers) => {
    handlersRef.current = handlers;
  }, []);

  const interpretEffects = useCallback(
    (effects: readonly UiEffect[]) => {
      const handlers = handlersRef.current;
      if (!handlers || effects.length === 0) {
        return;
      }
      for (const effect of effects) {
        const liveFacts = readLiveFactsRef.current();
        const target: EffectValidationTarget = {
          mounted: mountedRef.current,
          epoch: readInteractionState().epoch,
          sessionId: liveFacts.sessionId,
          permissionRequestId: liveFacts.permissionRequestId,
          askQuestionId: liveFacts.askQuestionId,
          turnId: liveFacts.turnId,
        };
        if (!isEffectStampCurrent(effect.stamp, target)) {
          continue;
        }
        switch (effect.kind) {
          case "focus_owner":
          case "arm_chord":
          case "disarm_chord":
          case "park_shell":
          case "restore_shell":
            break;
          case "clear_banner_error":
            handlers.clearBannerError();
            break;
          case "show_notice":
            handlers.showNotice(effect.message);
            break;
          case "capture_scroll":
            handlers.captureScroll(effect.query);
            break;
          case "restore_scroll":
            handlers.restoreScroll();
            break;
          case "close_search":
            handlers.closeSearch();
            break;
          case "stop_local_command":
            if (effect.stamp.sessionId !== null) {
              handlers.stopLocalCommand(effect.stamp.sessionId);
            }
            break;
          case "cancel_turn":
            handlers.cancelTurn();
            break;
          case "cancel_background_tasks":
            handlers.cancelBackgroundTasks();
            break;
          case "resolve_permission":
            handlers.resolvePermission(effect.optionId);
            break;
          case "cancel_permission":
            handlers.cancelPermission();
            break;
          case "submit_ask_question":
            handlers.submitAskQuestion(effect.answerText);
            break;
          case "dismiss_ask_question":
            handlers.dismissAskQuestion();
            break;
        }
      }
    },
    [readInteractionState],
  );

  const dispatch = useCallback(
    (event: InteractionEvent): readonly UiEffect[] => {
      const current = readInteractionState();
      const liveFacts = readLiveFactsRef.current();
      const result = transitionInteraction(current, event, liveFacts);
      if (result.state !== current) {
        setInteractionState(result.state);
      }
      if (result.effects.length > 0) {
        interpretEffects(result.effects);
      }
      return result.effects;
    },
    [readInteractionState, setInteractionState, interpretEffects],
  );

  const readOwner = useCallback(
    (): InteractionOwner => deriveInteractionOwner(readInteractionState(), readLiveFactsRef.current()),
    [readInteractionState],
  );

  const setOverlay = useCallback<Dispatch<SetStateAction<Overlay | null>>>(
    (next) => {
      const currentOverlay = readInteractionState().overlay;
      const resolved = typeof next === "function" ? next(currentOverlay) : next;
      if (resolved === null) {
        dispatch({ kind: "close_overlay", clearBanner: false });
      } else {
        dispatch({ kind: "open_overlay", overlay: resolved, clearBanner: false });
      }
    },
    [readInteractionState, dispatch],
  );

  const closeOverlay = useCallback(() => {
    dispatch({ kind: "close_overlay", clearBanner: true });
  }, [dispatch]);

  const closeOverlayKeepBanner = useCallback(() => {
    dispatch({ kind: "close_overlay", clearBanner: false });
  }, [dispatch]);

  const openDefaultModelPicker = useCallback(() => {
    dispatch({ kind: "open_overlay", overlay: { kind: "default_model_picker" }, clearBanner: true });
  }, [dispatch]);

  const reopenConfigSettings = useCallback(() => {
    dispatch({ kind: "open_overlay", overlay: { kind: "settings", tab: "config" }, clearBanner: false });
  }, [dispatch]);

  const handleOpenSwitcher = useCallback(() => {
    dispatch({ kind: "open_overlay", overlay: { kind: "sessions", focus: "open" }, clearBanner: true });
  }, [dispatch]);

  return {
    interactionState,
    readInteractionState,
    readOwner,
    dispatch,
    setEffectHandlers,
    overlay: interactionState.overlay,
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
