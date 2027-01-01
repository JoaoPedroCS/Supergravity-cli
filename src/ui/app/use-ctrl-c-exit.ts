import { useApp } from "ink";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useSafeInput } from "../input-adapter.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import type { PromptInputHandle } from "../PromptInput.js";
import { canPromptHandleInput, type InteractionOwner } from "./interaction-state.js";

export const CTRL_C_EXIT_NOTICE = "Press Ctrl+C again to exit";

export interface UseCtrlCExitOptions {
  exitWindowMs: number;
  overlayOpen: boolean;
  askOpen: boolean;
  readOwner?: () => InteractionOwner;
  isInputSuppressed?: () => boolean;
  queuedPromptCount?: number;
  activeBackgroundTaskCount?: number;
  promptRef: RefObject<PromptInputHandle | null>;
  askRef: RefObject<AskQuestionPickerHandle | null>;
}

export function useCtrlCExit({
  exitWindowMs,
  overlayOpen,
  askOpen,
  readOwner,
  isInputSuppressed,
  queuedPromptCount = 0,
  activeBackgroundTaskCount = 0,
  promptRef,
  askRef,
}: UseCtrlCExitOptions): { exitNotice: string | null } {
  const { exit } = useApp();
  const contextRef = useRef({ overlayOpen, askOpen, readOwner, isInputSuppressed });
  contextRef.current = { overlayOpen, askOpen, readOwner, isInputSuppressed };
  const [noticeVisible, setNoticeVisible] = useState(false);
  const armedUntilRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarm = useCallback(() => {
    armedUntilRef.current = 0;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setNoticeVisible(false);
  }, []);
  useEffect(() => disarm, [disarm]);
  useSafeInput(
    (input, key) => {
      if (!(key.ctrl && !key.shift && !key.meta && input === "c")) {
        return;
      }
      const { overlayOpen: overlay, askOpen: ask, readOwner: getOwner } = contextRef.current;
      const owner = getOwner?.();
      const clearsAsk = owner !== undefined ? owner === "ask-question" : ask;
      const clearsDraft = owner !== undefined ? canPromptHandleInput(owner) : !overlay;
      if (clearsAsk) {
        if (askRef.current?.clearOther()) {
          disarm();
          return;
        }
      } else if (clearsDraft) {
        // Terminals that send legacy \x03 for Ctrl+Shift+C: a selection means "copy".
        if (promptRef.current?.copySelection() || promptRef.current?.clear()) {
          disarm();
          return;
        }
      }
      if (Date.now() < armedUntilRef.current) {
        disarm();
        exit(130);
        return;
      }
      disarm();
      armedUntilRef.current = Date.now() + exitWindowMs;
      setNoticeVisible(true);
      timerRef.current = setTimeout(disarm, exitWindowMs);
      timerRef.current.unref?.();
    },
    {
      onPaste: "ignore",
      isSuppressed: () => contextRef.current.isInputSuppressed?.() === true,
    },
  );
  if (!noticeVisible) return { exitNotice: null };
  const details: string[] = [];
  if (queuedPromptCount > 0) {
    details.push(`${queuedPromptCount} queued prompt${queuedPromptCount === 1 ? "" : "s"} will be lost`);
  }
  if (activeBackgroundTaskCount > 0) {
    details.push(`${activeBackgroundTaskCount} background builder${activeBackgroundTaskCount === 1 ? "" : "s"} active`);
  }
  return {
    exitNotice: details.length > 0 ? `${CTRL_C_EXIT_NOTICE} · ${details.join(" · ")}` : CTRL_C_EXIT_NOTICE,
  };
}
