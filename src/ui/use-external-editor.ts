import type React from "react";
import { useCallback, useRef } from "react";
import { useApp, useStdin } from "ink";
import { editTextInEditor, withoutSignalKeys, type EditorResult } from "../input/external-editor.js";
import { collectAttachments, draftToState, type InputState } from "./prompt-editing.js";
import type { TerminalModes } from "./terminal-suspend.js";

export type EditDraft = (text: string) => Promise<EditorResult>;

const IMAGE_LABEL_RE = /\[Image #\d+\]/g;

/**
 * The draft an editor returned, rebuilt around the original images. Images are matched to
 * `[Image #N]` labels by position, so any change to the labels (or labels that were already
 * ambiguous, such as a pasted literal one) is refused rather than attaching the wrong image.
 */
export function draftFromEditor(snapshot: InputState, edited: string): { state: InputState } | { error: string } {
  const { displayText, images } = collectAttachments(snapshot);
  if (images.length > 0) {
    const before = displayText.match(IMAGE_LABEL_RE) ?? [];
    const after = edited.match(IMAGE_LABEL_RE) ?? [];
    if (before.length !== images.length || before.join("\u0000") !== after.join("\u0000")) {
      return { error: "The edit changed or added [Image #N] labels, so the draft was kept as it was" };
    }
  }
  return { state: draftToState(edited, images) };
}

interface ReadHandle {
  reading?: boolean;
  readStart?: () => number;
  readStop?: () => number;
}

/**
 * Detach every raw `data` listener on `stdin` (sgy's Ctrl+Enter and mouse observers), pause it
 * and stop its handle reading, so a child reading the terminal gets every key. `pause()` alone
 * leaves libuv reading into the stream's buffer, and Ink's read loop (still running the key
 * that opened the editor) would start it again, so the handle stays marked as reading:
 * `net.Socket` only starts a handle that isn't. Returns the undo.
 */
function handOffStdin(stdin: NodeJS.ReadableStream): () => void {
  const listeners = stdin.listeners("data") as Array<(...args: unknown[]) => void>;
  for (const listener of listeners) stdin.off("data", listener);
  stdin.pause();
  const handle = (stdin as { _handle?: ReadHandle })._handle;
  if (handle?.readStop && handle.readStart) {
    if (handle.reading) handle.readStop();
    handle.reading = true;
  }
  return () => {
    const current = stdin.listeners("data");
    for (const listener of listeners) if (!current.includes(listener)) stdin.on("data", listener);
    // The stream may be waiting on a read it already asked for, so start the handle directly.
    handle?.readStart?.();
  };
}

/**
 * `Ctrl+G`: hand the terminal to `$VISUAL`/`$EDITOR` for the draft and take it back. Ink's
 * `suspendTerminal` leaves and restores its own modes; `modes` covers sgy's. agy and other
 * sessions keep running meanwhile. Never sends, queues or cancels anything.
 */
export function useExternalEditor(modes: TerminalModes | undefined, edit: EditDraft = editTextInEditor): EditDraft {
  const { suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const busyRef = useRef(false);
  return useCallback(
    async (text: string): Promise<EditorResult> => {
      if (busyRef.current) return { kind: "failed", message: "The editor is already open" };
      // Windows console signal and input ownership still need verification.
      if (process.platform === "win32") {
        return { kind: "failed", message: "The external editor isn't available on Windows yet" };
      }
      busyRef.current = true;
      let result: EditorResult = { kind: "unchanged" };
      try {
        await suspendTerminal(async () => {
          modes?.leave();
          const reclaim = handOffStdin(stdin);
          try {
            // `stty` works on fd 0, so only a terminal there has signal keys to switch off.
            const restoreSignals = stdin === process.stdin && process.stdin.isTTY ? withoutSignalKeys() : () => {};
            if (!restoreSignals) {
              result = {
                kind: "failed",
                message: "Couldn't switch off the terminal's signal keys with stty, so the editor wasn't opened",
              };
              return;
            }
            try {
              result = await edit(text);
            } finally {
              restoreSignals();
            }
          } finally {
            reclaim();
          }
        });
      } catch (error) {
        result = {
          kind: "failed",
          message: `The editor failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      } finally {
        modes?.enter();
        busyRef.current = false;
      }
      return result;
    },
    [suspendTerminal, stdin, modes, edit],
  );
}

/**
 * The prompt side of `Ctrl+G`: send the draft as shown (pastes expanded, `[Image #N]` labels)
 * and put the edit back with the cursor at the end, unless the draft or session changed meanwhile.
 */
export function useDraftEditor(args: {
  editDraft: EditDraft | undefined;
  stateRef: React.RefObject<InputState>;
  sessionKey: string | undefined;
  invalidatePastes: () => void;
  replaceDraft: (next: InputState) => void;
  onError: ((message: string) => void) | undefined;
}): () => void {
  const latest = useRef(args);
  latest.current = args;
  return useCallback(() => {
    const { editDraft, stateRef, sessionKey, invalidatePastes } = latest.current;
    if (!editDraft) return;
    const snapshot = stateRef.current;
    // A clipboard read that lands after the editor opened must not change the draft under it.
    invalidatePastes();
    void editDraft(collectAttachments(snapshot).displayText).then((result) => {
      const { onError, replaceDraft } = latest.current;
      if (result.kind === "failed") {
        onError?.(result.message);
        return;
      }
      if (result.kind === "unchanged") return;
      if (latest.current.stateRef.current !== snapshot || latest.current.sessionKey !== sessionKey) {
        onError?.("The draft changed while the editor was open, so the edit was not applied");
        return;
      }
      const next = draftFromEditor(snapshot, result.text);
      if ("error" in next) onError?.(next.error);
      else replaceDraft(next.state);
    });
  }, []);
}
