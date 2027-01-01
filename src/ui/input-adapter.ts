import { useInput, usePaste, useStdin, type Key } from "ink";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef } from "react";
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
  readonly allowSameChunkAfterSwitch?: boolean;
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

  const optsRef = useRef({
    onPaste: opts.onPaste,
    allowRepeat: opts.allowRepeat ?? false,
    allowSameChunkAfterSwitch: opts.allowSameChunkAfterSwitch ?? false,
    isSuppressed: opts.isSuppressed,
    sessionSwitchGuard,
    hasSingleShot,
    instanceKey,
  });
  optsRef.current = {
    onPaste: opts.onPaste,
    allowRepeat: opts.allowRepeat ?? false,
    allowSameChunkAfterSwitch: opts.allowSameChunkAfterSwitch ?? false,
    isSuppressed: opts.isSuppressed,
    sessionSwitchGuard,
    hasSingleShot,
    instanceKey,
  };

  const consumedRef = useRef(false);
  const lastInstanceKeyRef = useRef(instanceKey);

  useLayoutEffect(() => {
    if (hasSingleShot && !Object.is(lastInstanceKeyRef.current, instanceKey)) {
      lastInstanceKeyRef.current = instanceKey;
      consumedRef.current = false;
    }
  }, [hasSingleShot, instanceKey]);

  const controls = useMemo<SafeInputControls>(() => {
    const syncAndReadConsumed = (): boolean => {
      const current = optsRef.current;
      if (!current.hasSingleShot) {
        return false;
      }
      if (!Object.is(lastInstanceKeyRef.current, current.instanceKey)) {
        lastInstanceKeyRef.current = current.instanceKey;
        consumedRef.current = false;
      }
      return consumedRef.current;
    };

    return {
      consume: () => {
        const current = optsRef.current;
        if (!current.hasSingleShot) {
          return;
        }
        if (!Object.is(lastInstanceKeyRef.current, current.instanceKey)) {
          lastInstanceKeyRef.current = current.instanceKey;
        }
        consumedRef.current = true;
      },
      isConsumed: syncAndReadConsumed,
    };
  }, []);

  useInput(
    (input, key) => {
      if (controls.isConsumed()) {
        return;
      }
      const current = optsRef.current;
      if (!current.allowSameChunkAfterSwitch && current.sessionSwitchGuard?.()) {
        return;
      }
      if (current.isSuppressed?.()) {
        return;
      }
      if (key.eventType === "release" || isEnterReleaseSequence(input)) {
        return;
      }
      if (key.super || key.hyper) {
        return;
      }
      if (!current.allowRepeat && key.eventType === "repeat") {
        return;
      }
      handlerRef.current(input, key, controls);
    },
    { isActive },
  );

  usePaste(
    (text) => {
      const current = optsRef.current;
      if (current.onPaste === "ignore") {
        return;
      }
      if (controls.isConsumed()) {
        return;
      }
      if (!current.allowSameChunkAfterSwitch && current.sessionSwitchGuard?.()) {
        return;
      }
      if (current.isSuppressed?.()) {
        return;
      }
      current.onPaste(text);
    },
    { isActive },
  );

  return controls;
}

export interface RawCsiInputOptions {
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly isActive?: boolean;
  readonly allowSameChunkAfterSwitch?: boolean;
  readonly isSuppressed?: () => boolean;
}

export function useRawCsiInput(handler: (chunk: string) => void, opts: RawCsiInputOptions = {}): void {
  const { stdin: inkStdin } = useStdin();
  const stdin = "stdin" in opts ? opts.stdin : inkStdin;
  const sessionSwitchGuard = useContext(SessionSwitchGuardContext);

  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const optsRef = useRef({
    isActive: opts.isActive ?? true,
    allowSameChunkAfterSwitch: opts.allowSameChunkAfterSwitch ?? false,
    isSuppressed: opts.isSuppressed,
    sessionSwitchGuard,
  });
  optsRef.current = {
    isActive: opts.isActive ?? true,
    allowSameChunkAfterSwitch: opts.allowSameChunkAfterSwitch ?? false,
    isSuppressed: opts.isSuppressed,
    sessionSwitchGuard,
  };

  useEffect(() => {
    if (!stdin) {
      return undefined;
    }
    const stripPaste = createBracketedPasteStripper();
    const onData = (raw: Buffer | string) => {
      const chunk = stripPaste(typeof raw === "string" ? raw : raw.toString("utf8"));
      if (chunk.length === 0) {
        return;
      }
      const current = optsRef.current;
      if (!current.isActive) {
        return;
      }
      if (!current.allowSameChunkAfterSwitch && current.sessionSwitchGuard?.()) {
        return;
      }
      if (current.isSuppressed?.()) {
        return;
      }
      handlerRef.current(chunk);
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [stdin]);
}
