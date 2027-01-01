import type React from "react";
import { useCallback, useEffect, useRef } from "react";
import { useApp, useStdin } from "ink";
import { editTextInEditor, withoutSignalKeys, type EditorResult } from "../input/external-editor.js";
import { collectAttachments, draftToState, type InputState } from "./prompt-editing.js";
import type { TerminalModes } from "./terminal-suspend.js";

export type EditDraft = (text: string) => Promise<EditorResult>;

const IMAGE_LABEL_RE = /\[Image #\d+\]/g;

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

function handOffStdin(stdin: NodeJS.ReadableStream): () => void {
  const listeners = stdin.listeners("data") as Array<(...args: unknown[]) => void>;
  for (const listener of listeners) stdin.off("data", listener);
  stdin.pause();
  const handle = (stdin as { _handle?: ReadHandle })._handle;
  if (handle?.readStop && handle.readStart) {
    if (handle.reading) handle.readStop();
    // Keep handle.reading = true so Ink's active read loop does not restart libuv reading before the editor exits (`net.Socket` only starts when false).
    handle.reading = true;
  }
  return () => {
    const current = stdin.listeners("data");
    for (const listener of listeners) if (!current.includes(listener)) stdin.on("data", listener);
    // The stream may be waiting on a read it already asked for, so start the handle directly.
    handle?.readStart?.();
  };
}

export function useExternalEditor(modes: TerminalModes | undefined, edit: EditDraft = editTextInEditor): EditDraft {
  const { suspendTerminal } = useApp();
  const { stdin } = useStdin();
  const busyRef = useRef(false);
  return useCallback(
    async (text: string): Promise<EditorResult> => {
      if (busyRef.current) return { kind: "failed", message: "The editor is already open" };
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
  const mountedRef = useRef(true);
  const sessionGenRef = useRef(0);
  const prevSessionKeyRef = useRef(args.sessionKey);
  if (prevSessionKeyRef.current !== args.sessionKey) {
    prevSessionKeyRef.current = args.sessionKey;
    sessionGenRef.current += 1;
  }
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenRef.current += 1;
    };
  }, []);
  return useCallback(() => {
    const { editDraft, stateRef, sessionKey, invalidatePastes } = latest.current;
    if (!editDraft) return;
    const snapshot = stateRef.current;
    const gen = sessionGenRef.current;
    invalidatePastes();
    void editDraft(collectAttachments(snapshot).displayText)
      .then((result) => {
        if (!mountedRef.current || sessionGenRef.current !== gen || latest.current.sessionKey !== sessionKey) {
          return;
        }
        const { onError, replaceDraft } = latest.current;
        if (result.kind === "failed") {
          onError?.(result.message);
          return;
        }
        if (result.kind === "unchanged") return;
        if (latest.current.stateRef.current !== snapshot) {
          onError?.("The draft changed while the editor was open, so the edit was not applied");
          return;
        }
        const next = draftFromEditor(snapshot, result.text);
        if ("error" in next) onError?.(next.error);
        else replaceDraft(next.state);
      })
      .catch((error: unknown) => {
        if (!mountedRef.current || sessionGenRef.current !== gen || latest.current.sessionKey !== sessionKey) {
          return;
        }
        latest.current.onError?.(`The editor failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  }, []);
}
