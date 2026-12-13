import type { Key } from "ink";
import type React from "react";
import { useEffect, useRef } from "react";
import { EMPTY_STATE, insertAt, sanitizeInput, type InputState } from "./prompt-editing.js";
import { isCtrlEnterSequence, splitTrailingEnter } from "./prompt-keys.js";
import { extractPrintableInput } from "./terminal.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

/** Per-session command state that outlives a session switch. Memory only, never `history.json`. */
export interface SessionShellState {
  kill: { current: string };
  stash: string | null;
  recall: string[];
  /** A command left in the prompt when the session was switched away. */
  draft: string | null;
}

export interface ShellMode {
  active: boolean;
  memory: SessionShellState;
  isActive(): boolean;
  /** Runs before every other prompt key; true when the key was handled here. */
  handleKey(input: string, key: Key, current: InputState): boolean;
  /** A paste in command mode: plain text, never chips, images or an Enter. */
  handlePaste(text: string): boolean;
  /** Ctrl+C on a command: drop it and leave command mode, without touching the prompt stash. */
  clear(): boolean;
  /** Before a prompt draft is restored into the input: leave an empty command mode. */
  yieldToPrompt(): boolean;
}

/**
 * `!` command mode for the active-session prompt. A `!` typed alone on an empty draft enters
 * it; only a separate Enter runs the command (through `onRun`), and nothing typed here can
 * reach the prompt's submit, slash menu, history, queue or force-send paths.
 */
export function useShellMode(args: {
  enabled: boolean;
  sessions?: Map<string, SessionShellState>;
  insertCommandText: (text: string) => void;
  sessionKey: string | undefined;
  stateRef: React.RefObject<InputState>;
  commitState: (next: InputState) => void;
  resetInput: (next: InputState) => void;
  onRun: ((command: string) => boolean) | undefined;
}): ShellMode {
  const { enabled, sessionKey, stateRef, commitState, resetInput, onRun } = args;
  const [active, isActive, setActive] = useChunkSafeState(false);
  const sessionsRef = useRef(new Map<string, SessionShellState>());
  const sessions = args.sessions ?? sessionsRef.current;
  const keyRef = useRef(sessionKey);

  const stateFor = (key = ""): SessionShellState => {
    let state = sessions.get(key);
    if (!state) {
      state = { recall: [], draft: null, stash: null, kill: { current: "" } };
      sessions.set(key, state);
    }
    return state;
  };

  const leave = (): void => {
    setActive(false);
  };

  // A command stays with the session it was typed in: park it on a switch, bring it back on return.
  useEffect(() => {
    const previous = keyRef.current;
    keyRef.current = sessionKey;
    if (previous === sessionKey) return;
    if (isActive()) {
      const parked = sessions.get(previous ?? "");
      if (parked) parked.draft = stateRef.current.value;
      leave();
      resetInput(EMPTY_STATE);
    }
    const returning = stateFor(sessionKey);
    const current = stateRef.current;
    if (enabled && returning.draft != null && current.value.length === 0 && current.images.length === 0) {
      setActive(true);
      resetInput({ ...EMPTY_STATE, value: returning.draft, cursor: returning.draft.length });
      returning.draft = null;
    }
  }, [sessionKey]);

  useEffect(() => {
    if (!enabled && isActive()) {
      resetInput(EMPTY_STATE);
      leave();
    }
  }, [enabled]);

  const run = (current: InputState): void => {
    const command = current.value;
    if (command.trim().length === 0 || !onRun) return;
    if (!onRun(command)) return;
    const state = stateFor(sessionKey);
    state.stash = null;
    if (state.recall.at(-1) !== command) state.recall.push(command);
    leave();
    resetInput(EMPTY_STATE);
  };

  const isEmpty = (current: InputState): boolean => current.value.length === 0 && current.images.length === 0;

  return {
    active,
    memory: stateFor(sessionKey),
    isActive,
    handleKey(input, key, current) {
      if (!enabled) return false;
      if (!isActive()) {
        if (!isEmpty(current) || key.ctrl || key.meta) return false;
        if (input === "!") {
          resetInput(EMPTY_STATE);
          setActive(true);
          return true;
        }
        // `!cmd⏎` in one event (a paste without bracketed paste, a script): keep it as text, drop the Enter.
        const line = input.length > 1 && input.startsWith("!") ? splitTrailingEnter(input) : null;
        if (line === null) return false;
        commitState(insertAt(current, sanitizeInput(extractPrintableInput(line))));
        return true;
      }
      if (key.escape || ((key.backspace || key.delete) && !key.ctrl && !key.meta)) {
        if (!isEmpty(current)) return false;
        leave();
        return true;
      }
      // No force-send or completion for a command.
      if ((key.return && key.ctrl) || isCtrlEnterSequence(input) || key.tab) return true;
      if ((key.return && !key.shift && !key.meta) || /^\r+$/.test(input)) {
        run(current);
        return true;
      }
      if (input.length > 1 && !key.ctrl && !key.meta) {
        const line = splitTrailingEnter(input);
        if (line !== null) {
          // A batched `cmd⏎` is text: only a separate Enter runs a command.
          commitState(insertAt(current, sanitizeInput(extractPrintableInput(line))));
          return true;
        }
      }
      return false;
    },
    handlePaste(text) {
      if (!isActive()) return false;
      if (text.length > 0) args.insertCommandText(text);
      return true;
    },
    clear() {
      if (!isActive()) return false;
      stateFor(sessionKey).stash = stateRef.current.value || null;
      leave();
      resetInput(EMPTY_STATE);
      return true;
    },
    yieldToPrompt() {
      if (!isActive()) return true;
      if (!isEmpty(stateRef.current)) return false;
      leave();
      return true;
    },
  };
}
