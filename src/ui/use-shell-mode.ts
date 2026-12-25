import type { Key } from "ink";
import type React from "react";
import { useCallback, useEffect, useRef } from "react";
import { isStandaloneShellTrigger } from "./app/interaction-state.js";
import { EMPTY_STATE, insertAt, sanitizeInput, type InputState } from "./prompt-editing.js";
import { isCtrlEnterSequence, splitTrailingEnter } from "./prompt-keys.js";
import { extractPrintableInput } from "./terminal.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface SessionShellState {
  kill: { current: string };
  stash: string | null;
  recall: string[];
  draft: string | null;
}

export interface ShellMode {
  active: boolean;
  memory: SessionShellState;
  isActive(): boolean;
  handleKey(input: string, key: Key, current: InputState): boolean;
  handlePaste(text: string): boolean;
  clear(): boolean;
  yieldToPrompt(): boolean;
}

function getOrCreateShellState(sessions: Map<string, SessionShellState>, key = ""): SessionShellState {
  let state = sessions.get(key);
  if (!state) {
    state = { recall: [], draft: null, stash: null, kill: { current: "" } };
    sessions.set(key, state);
  }
  return state;
}

function isEmptyInput(current: InputState): boolean {
  return current.value.length === 0 && current.images.length === 0;
}

export function useShellMode(args: {
  enabled: boolean;
  sessions?: Map<string, SessionShellState>;
  insertCommandText: (text: string) => void;
  sessionKey: string | undefined;
  stateRef: React.RefObject<InputState>;
  commitState: (next: InputState) => void;
  resetInput: (next: InputState) => void;
  onRun: ((command: string) => boolean) | undefined;
  onActiveChange?: (active: boolean, options?: { restore?: boolean }) => void;
}): ShellMode {
  const { enabled, sessionKey, stateRef, commitState, resetInput, onRun, onActiveChange } = args;
  const [active, isActive, setActive] = useChunkSafeState(false);
  const sessionsRef = useRef(new Map<string, SessionShellState>());
  const sessions = args.sessions ?? sessionsRef.current;
  const keyRef = useRef(sessionKey);
  const latestRef = useRef({ enabled, sessions, resetInput, onActiveChange });
  latestRef.current = { enabled, sessions, resetInput, onActiveChange };

  const setShellActive = useCallback(
    (next: boolean, options?: { restore?: boolean }): void => {
      const changed = isActive() !== next;
      setActive(next);
      if (changed) {
        latestRef.current.onActiveChange?.(next, options);
      }
    },
    [isActive, setActive],
  );

  const initializedRef = useRef(false);

  useEffect(() => {
    const previous = keyRef.current;
    keyRef.current = sessionKey;
    const isInitialMount = !initializedRef.current;
    initializedRef.current = true;
    if (!isInitialMount && previous === sessionKey) return;
    const { enabled: isEnabled, sessions: currentSessions, resetInput: reset } = latestRef.current;
    if (!isInitialMount && isActive()) {
      const parked = currentSessions.get(previous ?? "");
      if (parked) parked.draft = stateRef.current.value;
      setShellActive(false);
      reset(EMPTY_STATE);
    }
    const returning = getOrCreateShellState(currentSessions, sessionKey);
    const current = stateRef.current;
    if (isEnabled && returning.draft != null && isEmptyInput(current)) {
      setShellActive(true, { restore: true });
      reset({ ...EMPTY_STATE, value: returning.draft, cursor: returning.draft.length });
      returning.draft = null;
    }
  }, [sessionKey, stateRef, isActive, setShellActive]);

  useEffect(
    () => () => {
      initializedRef.current = false;
      if (!isActive()) return;
      const { sessions: currentSessions, onActiveChange: notify } = latestRef.current;
      const draft = stateRef.current.value;
      if (draft.length > 0) {
        getOrCreateShellState(currentSessions, keyRef.current).draft = draft;
      }
      notify?.(false);
    },
    [isActive, stateRef],
  );

  useEffect(() => {
    if (!enabled && isActive()) {
      latestRef.current.resetInput(EMPTY_STATE);
      setShellActive(false);
    }
  }, [enabled, isActive, setShellActive]);

  const yieldToPrompt = useCallback((): boolean => {
    if (!isActive()) return true;
    if (!isEmptyInput(stateRef.current)) return false;
    setShellActive(false);
    return true;
  }, [isActive, setShellActive, stateRef]);

  const run = (current: InputState): void => {
    const command = current.value;
    if (command.trim().length === 0 || !onRun) return;
    if (!onRun(command)) return;
    const state = getOrCreateShellState(sessions, sessionKey);
    state.stash = null;
    if (state.recall.at(-1) !== command) state.recall.push(command);
    setShellActive(false);
    resetInput(EMPTY_STATE);
  };

  return {
    active,
    memory: getOrCreateShellState(sessions, sessionKey),
    isActive,
    handleKey(input, key, current) {
      if (!enabled) return false;
      if (!isActive()) {
        if (isStandaloneShellTrigger(input, key, isEmptyInput(current), "prompt", enabled)) {
          resetInput(EMPTY_STATE);
          setShellActive(true);
          return true;
        }
        if (!isEmptyInput(current) || key.ctrl || key.meta) return false;
        const line = input.length > 1 && input.startsWith("!") ? splitTrailingEnter(input) : null;
        if (line === null) return false;
        commitState(insertAt(current, sanitizeInput(extractPrintableInput(line))));
        return true;
      }
      if (key.escape || ((key.backspace || key.delete) && !key.ctrl && !key.meta)) {
        if (!isEmptyInput(current)) return false;
        setShellActive(false);
        return true;
      }
      if ((key.return && key.ctrl) || isCtrlEnterSequence(input) || key.tab) return true;
      if ((key.return && !key.shift && !key.meta) || /^\r+$/.test(input)) {
        run(current);
        return true;
      }
      if (input.length > 1 && !key.ctrl && !key.meta) {
        const line = splitTrailingEnter(input);
        if (line !== null) {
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
      getOrCreateShellState(sessions, sessionKey).stash = stateRef.current.value || null;
      setShellActive(false);
      resetInput(EMPTY_STATE);
      return true;
    },
    yieldToPrompt,
  };
}
