import { useEffect, useRef, type RefObject } from "react";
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
  commitState: (next: InputState) => void;
  imagesSupported: boolean;
  onAttachError?: (message: string) => void;
  readClipboardContent?: () => Promise<ClipboardContent>;
  readClipboardImage?: () => Promise<PromptImage>;
  loadPastedImage: (
    text: string,
    options: { imagesSupported: boolean; cwd?: string },
  ) => Promise<PromptImage | null>;
  /** The folder a pasted `./` or `../` path resolves against (default: the process cwd). */
  cwd?: string;
}

export interface PromptPaste {
  /** Read the clipboard (Ctrl+V or an empty bracketed paste) into the draft. */
  pasteClipboard: (textOnly?: boolean) => void;
  /**
   * Insert pasted text, or attach it as an image when it is a path to a .png/.jpg/.webp
   * file (pasted or dragged in). Without image support the path stays as text.
   */
  insertCommandText: (raw: string) => void;
  insertPastedText: (raw: string) => void;
  /** Drop every clipboard or image read still in flight. */
  invalidate: () => void;
}

export function usePromptPaste({
  stateRef,
  commitState,
  imagesSupported,
  onAttachError,
  readClipboardContent,
  readClipboardImage,
  loadPastedImage,
  cwd,
}: PromptPasteOptions): PromptPaste {
  // A read that finishes after the input was cleared, submitted or unmounted must not
  // revive a chip: reads are tagged with a generation and dropped when stale.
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
    return () => !mountedRef.current || gen !== genRef.current;
  };

  const reportError = (error: unknown): void => {
    onAttachError?.(error instanceof Error ? error.message : String(error));
  };

  const insertCommandText = (raw: string): void => {
    const text = sanitizeInput(stripTerminalControls(normalizeNewlines(raw), { keepLayout: true }));
    if (text) commitState(insertAt(stateRef.current, text));
  };

  const insertPastedText = (raw: string): void => {
    // Pasted logs carry colour codes and BEL/BS; keep only text, newlines and tabs.
    const text = sanitizeInput(stripTerminalControls(normalizeNewlines(raw), { keepLayout: true }));
    if (text.length === 0) {
      return;
    }
    if (!isCandidateImagePath(text)) {
      commitState(insertPasted(stateRef.current, text));
      return;
    }
    const isStale = staleCheck();
    void loadPastedImage(text, { imagesSupported, ...(cwd ? { cwd } : {}) }).then(
      (image) => {
        if (isStale()) {
          return;
        }
        commitState(image ? attachImage(stateRef.current, image) : insertPasted(stateRef.current, text));
      },
      (error: unknown) => {
        if (isStale()) {
          return;
        }
        reportError(error);
        commitState(insertPasted(stateRef.current, text));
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
          insertPastedText(content.text);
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

  return {
    pasteClipboard,
    insertCommandText,
    insertPastedText,
    invalidate: () => {
      genRef.current += 1;
    },
  };
}
