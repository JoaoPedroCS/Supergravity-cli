import { useCallback, useRef } from "react";
import type { SessionStore } from "../../store/session-store.js";
import type { SessionState } from "../../types/acp.js";
import { errorMessage } from "../../util/guards.js";
import type { AcpClientLike } from "../App.js";
import type { SessionAccentColor } from "../session-colors.js";

export interface SessionActionsDeps {
  client: AcpClientLike;
  store: SessionStore;
  activeSession: SessionState | null;
  setBannerError: (message: string | null) => void;
  /** Closes the open overlay (pickers close themselves after a selection). */
  closeOverlay: () => void;
  saveDefaultEffortFromPicker: (level: string) => void;
}

/** Picker selections, permission and ask-question answers, and mode cycling for the active session. */
export function useSessionActions({
  client,
  store,
  activeSession,
  setBannerError,
  closeOverlay,
  saveDefaultEffortFromPicker,
}: SessionActionsDeps) {
  const activeSessionId = activeSession?.sessionId ?? null;

  const selectModelAndEffort = useCallback(
    async (modelId: string, effort?: string) => {
      setBannerError(null);
      closeOverlay();
      if (!activeSessionId || !activeSession) {
        return;
      }
      // A failed switch is reported in the banner only: the session keeps its
      // state, so a pending permission stays on screen and can still be answered.
      if (modelId !== activeSession.modelId) {
        try {
          await client.setModel(activeSessionId, modelId);
        } catch (error) {
          setBannerError(`Failed to change model: ${errorMessage(error)}`);
          return;
        }
        if (effort && effort.length > 0) {
          try {
            await client.setConfigOption(activeSessionId, "thought_level", effort);
          } catch (error) {
            setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
          }
        }
        return;
      }
      if (effort && effort.length > 0 && effort !== activeSession.thoughtLevel) {
        try {
          await client.setConfigOption(activeSessionId, "thought_level", effort);
        } catch (error) {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        }
      }
    },
    [client, activeSessionId, activeSession, setBannerError, closeOverlay],
  );

  const selectConfig = useCallback(
    (configId: string, value: string) => {
      setBannerError(null);
      closeOverlay();
      if (!activeSessionId) {
        return;
      }
      void client
        .setConfigOption(activeSessionId, configId, value)
        .catch((error) => {
          setBannerError(`Failed to change ${configId}: ${errorMessage(error)}`);
        });
    },
    [client, activeSessionId, setBannerError, closeOverlay],
  );

  const selectEffort = useCallback(
    (level: string, options: { saveAsDefault: boolean }) => {
      setBannerError(null);
      closeOverlay();
      if (!activeSessionId) {
        return;
      }
      void client
        .setConfigOption(activeSessionId, "thought_level", level)
        .catch((error) => {
          setBannerError(`Failed to change thought_level: ${errorMessage(error)}`);
        });
      if (options.saveAsDefault) {
        saveDefaultEffortFromPicker(level);
      }
    },
    [client, activeSessionId, setBannerError, closeOverlay, saveDefaultEffortFromPicker],
  );

  const selectColor = useCallback(
    (color: SessionAccentColor | "default") => {
      setBannerError(null);
      closeOverlay();
      if (!activeSessionId) {
        return;
      }
      try {
        store.setSessionLocalColor(
          activeSessionId,
          color === "default" ? undefined : color,
        );
      } catch (error) {
        setBannerError(`Failed to save session color: ${errorMessage(error)}`);
      }
    },
    [store, activeSessionId, setBannerError, closeOverlay],
  );

  const modeCyclingRef = useRef(false);
  const cycleMode = useCallback(() => {
    if (
      !activeSessionId ||
      !activeSession ||
      activeSession.availableModes.length <= 1 ||
      modeCyclingRef.current
    ) {
      return;
    }
    const modes = activeSession.availableModes;
    const currentIdx = modes.findIndex((m) => m.id === activeSession.modeId);
    const nextMode = modes[(currentIdx + 1) % modes.length];
    if (!nextMode) {
      return;
    }
    modeCyclingRef.current = true;
    client
      .setConfigOption(activeSessionId, "mode", nextMode.id)
      .catch((error) => {
        setBannerError(`Failed to change mode: ${errorMessage(error)}`);
      })
      .finally(() => {
        modeCyclingRef.current = false;
      });
  }, [client, activeSessionId, activeSession, setBannerError]);

  const selectPermission = useCallback(
    (optionId: string) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      client.resolvePermission(activeSessionId, {
        outcome: "selected",
        optionId,
      });
    },
    [client, activeSessionId, setBannerError],
  );

  const cancelPermission = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    setBannerError(null);
    client.resolvePermission(activeSessionId, { outcome: "cancelled" });
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId, setBannerError]);

  const submitAskQuestion = useCallback(
    (answerText: string) => {
      if (!activeSessionId) {
        return;
      }
      setBannerError(null);
      store.markAskQuestionAnswered(activeSessionId);
      void client.sendPrompt(activeSessionId, answerText).catch((error) => {
        setBannerError(`Failed to send answer: ${errorMessage(error)}`);
      });
    },
    [client, store, activeSessionId, setBannerError],
  );

  const dismissAskQuestion = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    setBannerError(null);
    store.restoreAskQuestionChoices(activeSessionId);
  }, [store, activeSessionId, setBannerError]);

  return {
    selectModelAndEffort,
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
