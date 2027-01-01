import { useInput, usePaste, useStdin, type Key } from "ink";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createBracketedPasteStripper, isEnterReleaseSequence } from "./prompt-keys.js";

const SessionSwitchGuardContext = createContext<(() => boolean) | null>(null);

export const SessionSwitchGuardProvider = SessionSwitchGuardContext.Provider;

export function isPlainKey(key: Pick<Key, "ctrl" | "meta" | "shift" | "super" | "hyper" | "eventType">): boolean {
  return (
    !key.ctrl &&
    !key.meta &&
    !key.shift &&
    !key.super &&
    !key.hyper &&
    (key.eventType === undefined || key.eventType === "press")
  );
}

function isInputSuppressed(
  isSuppressed: (() => boolean) | undefined,
  sessionSwitchGuard: (() => boolean) | null,
): boolean {
  return Boolean(sessionSwitchGuard?.() || isSuppressed?.());
}

export interface SafeInputSingleShot {
  readonly instanceKey: unknown;
}

export interface SafeInputControls {
  readonly consume: () => void;
  readonly isConsumed: () => boolean;
}

export interface SafeInputOptions {
  readonly isActive?: boolean;
  readonly onPaste: "ignore" | ((text: string) => void);
  readonly allowRepeat?: boolean;
  readonly isSuppressed?: () => boolean;
  readonly singleShot?: SafeInputSingleShot;
}

export function useSafeInput(
  handler: (input: string, key: Key, controls: SafeInputControls) => void,
  opts: SafeInputOptions,
): SafeInputControls {
  const isActive = opts.isActive ?? true;
  const sessionSwitchGuard = useContext(SessionSwitchGuardContext);
  const hasSingleShot = opts.singleShot !== undefined;
  const instanceKey = opts.singleShot?.instanceKey;

  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const sessionSwitchGuardRef = useRef(sessionSwitchGuard);
  sessionSwitchGuardRef.current = sessionSwitchGuard;

  const consumedRef = useRef(false);
  const lastInstanceKeyRef = useRef(instanceKey);

  const syncSingleShot = useCallback((enabled: boolean, key: unknown): boolean => {
    if (!enabled) {
      return false;
    }
    if (!Object.is(lastInstanceKeyRef.current, key)) {
      lastInstanceKeyRef.current = key;
      consumedRef.current = false;
    }
    return true;
  }, []);

  useLayoutEffect(() => {
    syncSingleShot(hasSingleShot, instanceKey);
  }, [hasSingleShot, instanceKey, syncSingleShot]);

  const controls = useMemo<SafeInputControls>(() => {
    const syncCurrent = () => {
      const singleShot = optsRef.current.singleShot;
      return syncSingleShot(singleShot !== undefined, singleShot?.instanceKey);
    };
    return {
      consume: () => {
        if (syncCurrent()) {
          consumedRef.current = true;
        }
      },
      isConsumed: () => syncCurrent() && consumedRef.current,
    };
  }, [syncSingleShot]);

  const isBlocked = (): boolean =>
    controls.isConsumed() || isInputSuppressed(optsRef.current.isSuppressed, sessionSwitchGuardRef.current);

  useInput(
    (input, key) => {
      if (isBlocked()) {
        return;
      }
      if (key.eventType === "release" || isEnterReleaseSequence(input) || key.super || key.hyper) {
        return;
      }
      if (!optsRef.current.allowRepeat && key.eventType === "repeat") {
        return;
      }
      handlerRef.current(input, key, controls);
    },
    { isActive },
  );

  usePaste(
    (text) => {
      const onPaste = optsRef.current.onPaste;
      if (onPaste === "ignore" || isBlocked()) {
        return;
      }
      onPaste(text);
    },
    { isActive },
  );

  return controls;
}

export interface RawCsiInputOptions {
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly isActive?: boolean;
  readonly isSuppressed?: () => boolean;
}

export function useRawCsiInput(handler: (chunk: string) => void, opts: RawCsiInputOptions = {}): void {
  const { stdin: inkStdin } = useStdin();
  const stdin = "stdin" in opts ? opts.stdin : inkStdin;
  const sessionSwitchGuard = useContext(SessionSwitchGuardContext);

  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const sessionSwitchGuardRef = useRef(sessionSwitchGuard);
  sessionSwitchGuardRef.current = sessionSwitchGuard;

  useEffect(() => {
    if (!stdin) {
      return undefined;
    }
    let live = true;
    const stripPaste = createBracketedPasteStripper();
    const onData = (raw: Buffer | string) => {
      const chunk = stripPaste(typeof raw === "string" ? raw : raw.toString("utf8"));
      if (chunk.length === 0 || sessionSwitchGuardRef.current?.()) {
        return;
      }
      queueMicrotask(() => {
        const current = optsRef.current;
        if (!live || current.isActive === false) {
          return;
        }
        if (isInputSuppressed(current.isSuppressed, sessionSwitchGuardRef.current)) {
          return;
        }
        handlerRef.current(chunk);
      });
    };
    stdin.on("data", onData);
    return () => {
      live = false;
      stdin.off("data", onData);
    };
  }, [stdin]);
}
