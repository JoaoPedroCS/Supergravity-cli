import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { useApp, useInput } from "ink";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import type { PromptInputHandle } from "../PromptInput.js";

export const CTRL_C_EXIT_NOTICE = "Press Ctrl+C again to exit";

export interface UseCtrlCExitOptions {
  exitWindowMs: number;
  /** An overlay, permission modal or ask-question picker is open. */
  overlayOpen: boolean;
  askOpen: boolean;
  /** Prompts waiting in any session's queue; quitting drops them. */
  queuedPromptCount?: number;
  /** Active (queued or running) background Builder tasks across sessions; quitting cancels them. */
  activeBackgroundTaskCount?: number;
  promptRef: RefObject<PromptInputHandle | null>;
  askRef: RefObject<AskQuestionPickerHandle | null>;
}

/**
 * Double Ctrl+C quits from anywhere: the first press clears a non-empty input (or the
 * ask-question "Other" text), or arms the exit and shows a notice for `exitWindowMs`; a
 * second press inside that window exits through the normal cleanup path (the CLI turns
 * 130 into the exit code). An open overlay never lets Ctrl+C clear the prompt draft.
 */
export function useCtrlCExit({
  exitWindowMs,
  overlayOpen,
  askOpen,
  queuedPromptCount = 0,
  activeBackgroundTaskCount = 0,
  promptRef,
  askRef,
}: UseCtrlCExitOptions): { exitNotice: string | null } {
  const { exit } = useApp();
  // Updated every render so the stable input handler sees the latest overlay state.
  const contextRef = useRef({ overlayOpen, askOpen });
  contextRef.current = { overlayOpen, askOpen };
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
  useInput((input, key) => {
    if (!(key.ctrl && !key.shift && !key.meta && input === "c")) {
      return;
    }
    const { overlayOpen: overlay, askOpen: ask } = contextRef.current;
    if (ask) {
      if (askRef.current?.clearOther()) {
        disarm();
        return;
      }
    } else if (!overlay) {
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
  });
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
