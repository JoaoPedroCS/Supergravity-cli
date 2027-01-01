import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { PromptImage } from "../types/acp.js";
import {
  IMAGES_UNSUPPORTED_MESSAGE,
  readClipboardContent as readSystemClipboardContent,
  type ClipboardContent,
} from "../input/clipboard.js";
import { isCandidateImagePath } from "../input/image-path.js";
import {
  attachImage,
  insertPasted,
  insertAt,
  normalizeNewlines,
  sanitizeInput,
  type InputState,
} from "./prompt-editing.js";
import { stripTerminalControls } from "../util/terminal-text.js";

interface PromptPasteOptions {
  stateRef: RefObject<InputState>;
  captureOwner: () => () => boolean;
  commitState: (next: InputState, preserveLiteral?: boolean) => void;
  imagesSupported: boolean;
  onAttachError?: (message: string) => void;
  readClipboardContent?: () => Promise<ClipboardContent>;
  readClipboardImage?: () => Promise<PromptImage>;
  loadPastedImage: (text: string, options: { imagesSupported: boolean; cwd?: string }) => Promise<PromptImage | null>;
  cwd?: string;
}

export interface PromptPaste {
  pasteClipboard: (textOnly?: boolean) => void;
  insertCommandText: (raw: string) => void;
  insertPastedText: (raw: string, options?: { suppressDropdown?: boolean }) => void;
  invalidate: () => void;
}

export function usePromptPaste({
  stateRef,
  captureOwner,
  commitState,
  imagesSupported,
  onAttachError,
  readClipboardContent,
  readClipboardImage,
  loadPastedImage,
  cwd,
}: PromptPasteOptions): PromptPaste {
  const genRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const staleCheck = (): (() => boolean) => {
    const gen = genRef.current;
    const ownsInput = captureOwner();
    return () => !mountedRef.current || gen !== genRef.current || !ownsInput();
  };

  const reportError = (error: unknown): void => {
    onAttachError?.(error instanceof Error ? error.message : String(error));
  };

  const insertCommandText = (raw: string): void => {
    const text = sanitizeInput(stripTerminalControls(normalizeNewlines(raw), { keepLayout: true }));
    if (text) commitState(insertAt(stateRef.current, text));
  };

  const insertPastedText = (raw: string, options?: { suppressDropdown?: boolean }): void => {
    const text = sanitizeInput(stripTerminalControls(normalizeNewlines(raw), { keepLayout: true }));
    if (text.length === 0) {
      return;
    }
    const suppress = options?.suppressDropdown === true;
    const commitPasted = (next: InputState): void => {
      commitState(suppress ? { ...next, literalInput: true } : next, suppress);
    };
    if (!isCandidateImagePath(text)) {
      commitPasted(insertPasted(stateRef.current, text));
      return;
    }
    const isStale = staleCheck();
    void loadPastedImage(text, { imagesSupported, ...(cwd ? { cwd } : {}) }).then(
      (image) => {
        if (isStale()) {
          return;
        }
        commitPasted(image ? attachImage(stateRef.current, image) : insertPasted(stateRef.current, text));
      },
      (error: unknown) => {
        if (isStale()) {
          return;
        }
        reportError(error);
        commitPasted(insertPasted(stateRef.current, text));
      },
    );
  };

  const pasteClipboard = (textOnly = false): void => {
    if (!readClipboardContent && readClipboardImage && !imagesSupported) {
      onAttachError?.(IMAGES_UNSUPPORTED_MESSAGE);
      return;
    }
    const read =
      readClipboardContent ??
      (readClipboardImage
        ? async (): Promise<ClipboardContent> => ({
            kind: "image",
            image: await readClipboardImage(),
          })
        : readSystemClipboardContent);
    const isStale = staleCheck();
    void read().then(
      (content) => {
        if (isStale()) {
          return;
        }
        if (textOnly) {
          if (content.kind === "text") insertCommandText(content.text);
        } else if (content.kind === "text") {
          insertPastedText(content.text, { suppressDropdown: true });
        } else if (imagesSupported) {
          commitState(attachImage(stateRef.current, content.image));
        } else {
          onAttachError?.(IMAGES_UNSUPPORTED_MESSAGE);
        }
      },
      (error: unknown) => {
        if (!isStale()) {
          reportError(error);
        }
      },
    );
  };

  const invalidate = useCallback((): void => {
    genRef.current += 1;
  }, []);

  return {
    pasteClipboard,
    insertCommandText,
    insertPastedText,
    invalidate,
  };
}
