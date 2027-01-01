import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { PromptImage } from "../../types/acp.js";
import type { CopyTarget } from "../copy-targets.js";
import type { DraftSnapshot } from "../prompt-editing.js";
import type { ToolViewTarget } from "../tool-call-view.js";
import { useChunkSafeState } from "../use-chunk-safe-state.js";
import { CHORD_TIMEOUT_MS } from "../use-key-chord.js";
import {
  createInitialInteractionState,
  deriveInteractionOwner,
  type EffectValidationTarget,
  type InteractionEvent,
  type InteractionFacts,
  type InteractionOwner,
  type InteractionState,
  isChordArmedForFacts,
  isEffectStampCurrent,
  transitionInteraction,
  type UiEffect,
} from "./interaction-state.js";
import type { OverlayHandlers } from "./OverlayHost.js";
import type { OpenedOverlay, Overlay } from "./overlay.js";
import type { LocalConfigActions } from "./use-local-config.js";
import type { PromptSubmissionActions } from "./use-prompt-submission.js";
import type { useSessionActions } from "./use-session-actions.js";

export interface InteractionEffectHandlers {
  clearBannerError: () => void;
  captureScroll: (sessionId: SessionId, query: string) => void;
  restoreScroll: () => void;
  closeSearch: () => void;
  stopLocalCommand: (sessionId: SessionId) => void;
  cancelTurn: (sessionId: SessionId) => void;
  cancelBackgroundTasks: (sessionId: SessionId) => void;
  resolvePermission: (sessionId: SessionId, optionId: string, requestId: string) => void;
  cancelPermission: (sessionId: SessionId, requestId: string) => void;
  submitAskQuestion: (sessionId: SessionId, answerText: string) => void;
  dismissAskQuestion: (sessionId: SessionId) => void;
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
  readChordArmed: () => boolean;
  markSessionSwitched: () => void;
  isSessionSwitchPending: () => boolean;
  dispatch: (event: InteractionEvent) => readonly UiEffect[];
  setEffectHandlers: (handlers: InteractionEffectHandlers) => void;
  overlay: OpenedOverlay | null;
  setOverlay: Dispatch<SetStateAction<Overlay | null>>;
  navigateToolView: (target: ToolViewTarget) => void;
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
  const chordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionSwitchTokenRef = useRef(0);
  const sessionSwitchPendingRef = useRef<number | null>(null);
  const dispatchRef = useRef<(event: InteractionEvent) => readonly UiEffect[]>(() => []);

  const markSessionSwitched = useCallback(() => {
    const token = ++sessionSwitchTokenRef.current;
    sessionSwitchPendingRef.current = token;
    queueMicrotask(() => {
      if (sessionSwitchPendingRef.current === token) {
        sessionSwitchPendingRef.current = null;
      }
    });
  }, []);

  const isSessionSwitchPending = useCallback(() => sessionSwitchPendingRef.current !== null, []);

  const clearChordTimer = useCallback(() => {
    if (chordTimerRef.current !== null) {
      clearTimeout(chordTimerRef.current);
      chordTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearChordTimer();
    };
  }, [clearChordTimer]);

  const setEffectHandlers = useCallback((handlers: InteractionEffectHandlers) => {
    handlersRef.current = handlers;
  }, []);

  const interpretEffects = useCallback(
    (effects: readonly UiEffect[]) => {
      if (effects.length === 0) {
        return;
      }
      const handlers = handlersRef.current;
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
          case "arm_chord": {
            clearChordTimer();
            const armStamp = effect.stamp;
            chordTimerRef.current = setTimeout(() => {
              chordTimerRef.current = null;
              dispatchRef.current({ kind: "chord_timeout", stamp: armStamp });
            }, CHORD_TIMEOUT_MS);
            break;
          }
          case "disarm_chord":
            clearChordTimer();
            break;
          case "clear_banner_error":
            handlers?.clearBannerError();
            break;
          case "capture_scroll":
            if (effect.stamp.sessionId !== null) {
              handlers?.captureScroll(effect.stamp.sessionId, effect.query);
            }
            break;
          case "restore_scroll":
            handlers?.restoreScroll();
            break;
          case "close_search":
            handlers?.closeSearch();
            break;
          case "stop_local_command":
            if (effect.stamp.sessionId !== null) {
              handlers?.stopLocalCommand(effect.stamp.sessionId);
            }
            break;
          case "cancel_turn":
            if (effect.stamp.sessionId !== null) {
              handlers?.cancelTurn(effect.stamp.sessionId);
            }
            break;
          case "cancel_background_tasks":
            if (effect.stamp.sessionId !== null) {
              handlers?.cancelBackgroundTasks(effect.stamp.sessionId);
            }
            break;
          case "resolve_permission":
            if (effect.stamp.sessionId !== null && effect.stamp.requestId !== null) {
              handlers?.resolvePermission(effect.stamp.sessionId, effect.optionId, effect.stamp.requestId);
            }
            break;
          case "cancel_permission":
            if (effect.stamp.sessionId !== null && effect.stamp.requestId !== null) {
              handlers?.cancelPermission(effect.stamp.sessionId, effect.stamp.requestId);
            }
            break;
          case "submit_ask_question":
            if (effect.stamp.sessionId !== null) {
              handlers?.submitAskQuestion(effect.stamp.sessionId, effect.answerText);
            }
            break;
          case "dismiss_ask_question":
            if (effect.stamp.sessionId !== null) {
              handlers?.dismissAskQuestion(effect.stamp.sessionId);
            }
            break;
        }
      }
    },
    [readInteractionState, clearChordTimer],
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
  dispatchRef.current = dispatch;

  const readOwner = useCallback(
    (): InteractionOwner => deriveInteractionOwner(readInteractionState(), readLiveFactsRef.current()),
    [readInteractionState],
  );

  const readChordArmed = useCallback(
    (): boolean => isChordArmedForFacts(readInteractionState(), readLiveFactsRef.current()),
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

  const navigateToolView = useCallback(
    (target: ToolViewTarget) => {
      dispatch({
        kind: "open_overlay",
        overlay: { kind: "tool_view", target },
        clearBanner: false,
        preserveInstance: true,
      });
    },
    [dispatch],
  );

  return {
    interactionState,
    readInteractionState,
    readOwner,
    readChordArmed,
    markSessionSwitched,
    isSessionSwitchPending,
    dispatch,
    setEffectHandlers,
    overlay: interactionState.overlay,
    setOverlay,
    navigateToolView,
    closeOverlay,
    closeOverlayKeepBanner,
    openDefaultModelPicker,
    reopenConfigSettings,
    handleOpenSwitcher,
  };
}

export interface UseOverlayHandlersOptions {
  isCurrentOverlay: (id: number) => boolean;
  closeOverlay: () => void;
  openDefaultModelPicker: () => void;
  reopenConfigSettings: () => void;
  setOverlay: Dispatch<SetStateAction<Overlay | null>>;
  navigateToolView: (target: ToolViewTarget) => void;
  setBannerError: (message: string | null) => void;
  actions: ReturnType<typeof useSessionActions>;
  config: LocalConfigActions;
  submission: PromptSubmissionActions;
  restorePrompt: (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => void;
  handleCopyTarget: (target: CopyTarget) => void;
  handleCopyToolView: (target: ToolViewTarget) => void;
  handleQuoteToolView: (target: ToolViewTarget) => boolean;
  bumpHistoryRevision: () => void;
}

export function useOverlayHandlers({
  isCurrentOverlay,
  closeOverlay,
  openDefaultModelPicker,
  reopenConfigSettings,
  setOverlay,
  navigateToolView,
  setBannerError,
  actions,
  config,
  submission,
  restorePrompt,
  handleCopyTarget,
  handleCopyToolView,
  handleQuoteToolView,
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
      isCurrentOverlay,
      onSubmitPrompt: submission.handleSubmitPrompt,
      onSessionlessSlash: submission.runSessionlessSlash,
      onSelectHelpItem: submission.handleRunPaletteCommand,
      onHistoryRecorded: bumpHistoryRevision,
      onNavigateToolView: navigateToolView,
      onCopyToolView: handleCopyToolView,
      onQuoteToolView: handleQuoteToolView,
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
      handleCopyToolView,
      handleQuoteToolView,
      submission.sendInitPrompt,
      submission.restartBackend,
      isCurrentOverlay,
      submission.handleSubmitPrompt,
      submission.runSessionlessSlash,
      submission.handleRunPaletteCommand,
      bumpHistoryRevision,
      navigateToolView,
      setOverlay,
    ],
  );
}
