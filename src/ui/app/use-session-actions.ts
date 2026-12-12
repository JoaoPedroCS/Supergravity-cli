import { useCallback, useRef } from "react";
import { isValidEffortLevel } from "../../domain/models.js";
import type { LocalConfigPatch } from "../../store/local-config.js";
import type { SessionStore } from "../../store/session-store.js";
import type { PendingPermission, SessionState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import type { CustomOrchestratorSelection } from "../CustomOrchestratorView.js";
import { formatModelWithEffort } from "../orchestrator-display.js";
import type { SessionAccentColor } from "../session-colors.js";

export interface SessionActionsDeps {
  client: AcpClientLike;
  store: SessionStore;
  activeSession: SessionState | null;
  setBannerError: (message: string | null) => void;
  /** Closes the open overlay (pickers close themselves after a selection). */
  closeOverlay: () => void;
  updateConfig: (patch: LocalConfigPatch) => void;
  showStatusNotice?: (message: string) => void;
  reopenConfigSettings?: () => void;
}

/** Picker selections, permission and ask-question answers, and mode cycling for the active session. */
export function useSessionActions({
  client,
  store,
  activeSession,
  setBannerError,
  closeOverlay,
  updateConfig,
  showStatusNotice,
  reopenConfigSettings,
}: SessionActionsDeps) {
  const activeSessionRef = useRef<SessionState | null>(activeSession);
  activeSessionRef.current = activeSession;

  const selectModelAndEffort = useCallback(
    async (modelId: string, effort?: string) => {
      setBannerError(null);
      closeOverlay();
      const session = activeSessionRef.current;
      if (!session) {
        return;
      }
      const sessionId = session.sessionId;
      const modelChanged = modelId !== session.modelId;
      // A failed switch is reported in the banner only: the session keeps its
      // state, so a pending permission stays on screen and can still be answered.
      if (modelChanged) {
        try {
          await client.setModel(sessionId, modelId);
        } catch (error) {
          setBannerError(`Failed to change model: ${errorMessage(error)}`);
          return;
        }
      }
      // A plain model pick drops a Planner label.
      if ((session.role ?? store.getSessionLocalMeta(sessionId)?.role) !== undefined) {
        try {
          store.setSessionRole(sessionId, undefined);
        } catch (error) {
          setBannerError(`Failed to save session role: ${errorMessage(error)}`);
        }
      }
      if (effort && effort.length > 0 && (modelChanged || effort !== session.thoughtLevel)) {
        try {
          await client.setConfigOption(sessionId, "thought_level", effort);
        } catch (error) {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        }
      }
    },
    [client, store, setBannerError, closeOverlay],
  );

  const selectConfig = useCallback(
    (configId: string, value: string) => {
      setBannerError(null);
      closeOverlay();
      const sessionId = activeSessionRef.current?.sessionId;
      if (!sessionId) {
        return;
      }
      void client
        .setConfigOption(sessionId, configId, value)
        .catch((error) => {
          setBannerError(`Failed to change ${configId}: ${errorMessage(error)}`);
        });
    },
    [client, setBannerError, closeOverlay],
  );

  const selectEffort = useCallback(
    (level: string, options: { saveAsDefault: boolean }) => {
      setBannerError(null);
      closeOverlay();
      const sessionId = activeSessionRef.current?.sessionId;
      if (!sessionId) {
        return;
      }
      void client
        .setConfigOption(sessionId, "thought_level", level)
        .catch((error) => {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        });
      if (options.saveAsDefault && isValidEffortLevel(level)) {
        updateConfig({ defaultEffort: level });
      }
    },
    [client, setBannerError, closeOverlay, updateConfig],
  );

  const selectColor = useCallback(
    (color: SessionAccentColor | "default") => {
      setBannerError(null);
      closeOverlay();
      const sessionId = activeSessionRef.current?.sessionId;
      if (!sessionId) {
        return;
      }
      try {
        store.setSessionLocalColor(
          sessionId,
          color === "default" ? undefined : color,
        );
      } catch (error) {
        setBannerError(`Failed to save session color: ${errorMessage(error)}`);
      }
    },
    [store, setBannerError, closeOverlay],
  );

  const modeCyclingRef = useRef<Set<string>>(new Set());
  const cycleMode = useCallback(() => {
    const session = activeSessionRef.current;
    if (!session) {
      return;
    }
    const sessionId = session.sessionId;
    if (
      session.availableModes.length <= 1 ||
      modeCyclingRef.current.has(sessionId)
    ) {
      return;
    }
    const modes = session.availableModes;
    const currentIdx = modes.findIndex((m) => m.id === session.modeId);
    const nextMode = modes[(currentIdx + 1) % modes.length];
    if (!nextMode) {
      return;
    }
    modeCyclingRef.current.add(sessionId);
    client
      .setConfigOption(sessionId, "mode", nextMode.id)
      .catch((error) => {
        setBannerError(`Failed to change mode: ${errorMessage(error)}`);
      })
      .finally(() => {
        modeCyclingRef.current.delete(sessionId);
      });
  }, [client, setBannerError]);

  const selectPermission = useCallback(
    (optionId: string, shown: PendingPermission) => {
      setBannerError(null);
      client.resolvePermission(shown.sessionId, { outcome: "selected", optionId }, shown.requestId);
    },
    [client, setBannerError],
  );

  const cancelPermission = useCallback(() => {
    const sessionId = activeSessionRef.current?.sessionId;
    if (!sessionId) {
      return;
    }
    setBannerError(null);
    client.resolvePermission(sessionId, { outcome: "cancelled" });
    void client.cancelTurn(sessionId).catch(() => {});
  }, [client, setBannerError]);

  const submitAskQuestion = useCallback(
    (answerText: string) => {
      const sessionId = activeSessionRef.current?.sessionId;
      if (!sessionId) {
        return;
      }
      setBannerError(null);
      store.markAskQuestionAnswered(sessionId);
      void client.sendPrompt(sessionId, answerText).catch((error) => {
        setBannerError(`Failed to send answer: ${errorMessage(error)}`);
      });
    },
    [client, store, setBannerError],
  );

  const dismissAskQuestion = useCallback(() => {
    const sessionId = activeSessionRef.current?.sessionId;
    if (!sessionId) {
      return;
    }
    setBannerError(null);
    store.restoreAskQuestionChoices(sessionId);
  }, [store, setBannerError]);

  const applyCustomOrchestratorConfig = useCallback(
    (selection: CustomOrchestratorSelection, saveAsDefault: boolean): string => {
      updateConfig({
        orchestrator: {
          enabled: true,
          planner: {
            model: selection.plannerModelId,
            effort: selection.plannerEffort,
          },
          builder: {
            model: selection.builderModelId,
            effort: selection.builderEffort,
          },
        },
        ...(saveAsDefault
          ? {
              defaultModel: selection.plannerModelId,
              defaultEffort: selection.plannerEffort,
              defaultRole: "planner" as const,
            }
          : {}),
      });
      const availableModels = activeSessionRef.current?.availableModels;
      const plannerLabel = formatModelWithEffort(
        selection.plannerModelId,
        selection.plannerEffort,
        availableModels,
      );
      const builderLabel = formatModelWithEffort(
        selection.builderModelId,
        selection.builderEffort,
        availableModels,
      );
      return `Orchestrator: ${plannerLabel} → ${builderLabel}${saveAsDefault ? " (saved as default)" : ""}`;
    },
    [updateConfig],
  );

  const selectCustomOrchestrator = useCallback(
    (
      selection: CustomOrchestratorSelection,
      options: { saveAsDefault: boolean },
    ) => {
      // The open session keeps its role and model: only a new session gets delegate_task.
      setBannerError(null);
      closeOverlay();
      applyCustomOrchestratorConfig(selection, options.saveAsDefault);
      showStatusNotice?.(
        options.saveAsDefault
          ? "Custom Orchestrator saved as default · applies to new sessions: /new"
          : "Custom Orchestrator applies to new sessions: Agents → + New session",
      );
    },
    [setBannerError, closeOverlay, applyCustomOrchestratorConfig, showStatusNotice],
  );

  const selectDefaultModel = useCallback(
    (modelId: string, effort?: string) => {
      setBannerError(null);
      updateConfig({
        defaultModel: modelId,
        defaultRole: undefined,
        ...(isValidEffortLevel(effort) ? { defaultEffort: effort } : {}),
      });
      reopenConfigSettings?.();
      const label = formatModelWithEffort(
        modelId,
        effort,
        activeSessionRef.current?.availableModels,
      );
      showStatusNotice?.(`Default model: ${label}`);
    },
    [setBannerError, updateConfig, reopenConfigSettings, showStatusNotice],
  );

  const selectDefaultCustomOrchestrator = useCallback(
    (selection: CustomOrchestratorSelection) => {
      setBannerError(null);
      const notice = applyCustomOrchestratorConfig(selection, true);
      reopenConfigSettings?.();
      showStatusNotice?.(notice);
    },
    [setBannerError, applyCustomOrchestratorConfig, reopenConfigSettings, showStatusNotice],
  );

  const selectNewSessionCustomOrchestrator = useCallback(
    (
      selection: CustomOrchestratorSelection,
      options: { saveAsDefault: boolean },
    ) => {
      setBannerError(null);
      const notice = applyCustomOrchestratorConfig(selection, options.saveAsDefault);
      showStatusNotice?.(notice);
    },
    [setBannerError, applyCustomOrchestratorConfig, showStatusNotice],
  );

  return {
    selectModelAndEffort,
    selectCustomOrchestrator,
    selectDefaultModel,
    selectDefaultCustomOrchestrator,
    selectNewSessionCustomOrchestrator,
    selectConfig,
    selectEffort,
    selectColor,
    cycleMode,
    selectPermission,
    cancelPermission,
    submitAskQuestion,
    dismissAskQuestion,
  };
}
