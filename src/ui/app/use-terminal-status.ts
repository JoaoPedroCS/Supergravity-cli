import { useEffect, useRef } from "react";
import type { SessionStatus } from "../../types/acp.js";
import { stripTerminalControls } from "../../util/terminal-text.js";
import type { TerminalModes } from "../terminal-suspend.js";

export const SAVE_WINDOW_TITLE = "\u001b[22;0t";
export const RESTORE_WINDOW_TITLE = "\u001b[23;0t";
export const OSC_PROGRESS_CLEAR = "\u001b]9;4;0;0\u0007";

const MAX_TERMINAL_TITLE_CHARS = 60;

export type TerminalProgressState = "running" | "paused" | "error" | "clear";

export function mapStatusToProgress(status: SessionStatus | null): TerminalProgressState {
  switch (status) {
    case "thinking":
    case "working":
      return "running";
    case "waiting_approval":
    case "waiting_input":
      return "paused";
    case "error":
      return "error";
    case "idle":
    case "done":
    case "interrupted":
    case null:
      return "clear";
  }
}

export function formatOscProgress(progress: TerminalProgressState): string {
  switch (progress) {
    case "running":
      return "\u001b]9;4;3;0\u0007";
    case "paused":
      return "\u001b]9;4;4;100\u0007";
    case "error":
      return "\u001b]9;4;2;100\u0007";
    case "clear":
      return OSC_PROGRESS_CLEAR;
  }
}

function sanitizeBoundedTitle(rawTitle: string | undefined): string {
  const clean = stripTerminalControls(rawTitle ?? "", { keepLayout: true })
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(clean);
  if (chars.length <= MAX_TERMINAL_TITLE_CHARS) {
    return clean;
  }
  return `${chars.slice(0, MAX_TERMINAL_TITLE_CHARS - 1).join("")}…`;
}

export function formatTerminalStatusTitle(status: SessionStatus | null, rawTitle: string | undefined): string {
  const title = sanitizeBoundedTitle(rawTitle);
  switch (status) {
    case "thinking":
    case "working":
      return title ? `● sgy: ${title}` : "● sgy";
    case "waiting_approval":
      return "◆ sgy: approval needed";
    case "waiting_input":
      return "◆ sgy: input needed";
    case "error":
      return title ? `✕ sgy: ${title}` : "✕ sgy";
    case "idle":
    case "done":
    case "interrupted":
    case null:
      return title ? `sgy: ${title}` : "sgy";
  }
}

export function buildTerminalStatusSequence(status: SessionStatus | null, rawTitle: string | undefined): string {
  const title = formatTerminalStatusTitle(status, rawTitle);
  const progress = mapStatusToProgress(status);
  return `\u001b]0;${title}\u0007${formatOscProgress(progress)}`;
}

export function useTerminalStatus(
  status: SessionStatus | null,
  title: string | undefined,
  terminalModes: TerminalModes | undefined,
): void {
  const sequence = buildTerminalStatusSequence(status, title);
  const lastWrittenRef = useRef<string | null>(null);
  const latestRef = useRef<string>(sequence);
  latestRef.current = sequence;

  useEffect(() => {
    const writeStatus = terminalModes?.writeStatus;
    if (!writeStatus) {
      return;
    }
    if (lastWrittenRef.current === sequence) {
      return;
    }
    if (writeStatus(sequence)) {
      lastWrittenRef.current = sequence;
    }
  }, [sequence, terminalModes]);

  useEffect(() => {
    const onEnter = terminalModes?.onEnter;
    const writeStatus = terminalModes?.writeStatus;
    const unsubscribe =
      onEnter && writeStatus
        ? onEnter(() => {
            lastWrittenRef.current = null;
            const latest = latestRef.current;
            if (writeStatus(latest)) {
              lastWrittenRef.current = latest;
            }
          })
        : undefined;
    return () => {
      unsubscribe?.();
      lastWrittenRef.current = null;
      terminalModes?.clearStatus?.();
    };
  }, [terminalModes]);
}
