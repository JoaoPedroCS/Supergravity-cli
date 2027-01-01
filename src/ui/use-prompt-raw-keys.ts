import { useEffect, useRef, type RefObject } from "react";
import { createBracketedPasteStripper } from "./prompt-keys.js";

export interface PromptRawKeyHandlers {
  stdin: NodeJS.ReadableStream | undefined;
  disabled: boolean;
  consumePriorKeyRef: RefObject<(() => boolean) | undefined>;
  readCanHandleInputRef: RefObject<(() => boolean) | undefined>;
  isHistorySearchActive: () => boolean;
  acceptHistorySearch: () => void;
  onForceSend: () => void;
  onInsertNewline: () => void;
  onCopySelection: () => void;
}

// Ink drops unrecognized CSI sequences (xterm modifyOtherKeys Ctrl+Enter `\u001b[27;5;13~`
// and Ctrl+Shift+C `\u001b[27;6;67~`) before `useInput`, so observe them on `stdin` data events.
export function usePromptRawKeys({
  stdin,
  disabled,
  consumePriorKeyRef,
  readCanHandleInputRef,
  isHistorySearchActive,
  acceptHistorySearch,
  onForceSend,
  onInsertNewline,
  onCopySelection,
}: PromptRawKeyHandlers): void {
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const callbacksRef = useRef({
    isHistorySearchActive,
    acceptHistorySearch,
    onForceSend,
    onInsertNewline,
    onCopySelection,
  });
  callbacksRef.current = {
    isHistorySearchActive,
    acceptHistorySearch,
    onForceSend,
    onInsertNewline,
    onCopySelection,
  };

  useEffect(() => {
    if (!stdin) {
      return undefined;
    }
    const stripPaste = createBracketedPasteStripper();
    const onData = (raw: Buffer | string) => {
      const chunk = stripPaste(typeof raw === "string" ? raw : raw.toString("utf8"));
      if (chunk.length === 0 || disabledRef.current) {
        return;
      }
      if (consumePriorKeyRef.current?.()) {
        return;
      }
      if (readCanHandleInputRef.current && !readCanHandleInputRef.current()) {
        return;
      }
      const callbacks = callbacksRef.current;
      if (callbacks.isHistorySearchActive()) {
        if (chunk.includes("\u001b[27;5;13~")) {
          callbacks.acceptHistorySearch();
        }
        return;
      }
      if (chunk.includes("\u001b[27;5;13~")) {
        callbacks.onForceSend();
        return;
      }
      if (chunk.includes("\u001b[27;2;13~")) {
        callbacks.onInsertNewline();
        return;
      }
      if (chunk.includes("\u001b[27;6;67~") || chunk.includes("\u001b[27;6;99~")) {
        callbacks.onCopySelection();
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [stdin, consumePriorKeyRef, readCanHandleInputRef]);
}
