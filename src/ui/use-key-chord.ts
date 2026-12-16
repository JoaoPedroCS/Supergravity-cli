import { useEffect, useRef } from "react";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export const CHORD_TIMEOUT_MS = 1500;

export interface KeyChord {
  isArmed(): boolean;
  armed: boolean;
  arm(): void;
  disarm(): void;
}

export function useKeyChord(enabled: boolean, epoch: string | null): KeyChord {
  const [armed, isArmed, setArmed] = useChunkSafeState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armedEpochRef = useRef<string | null>(null);

  const disarm = (): void => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    if (isArmed()) setArmed(false);
  };
  const arm = (): void => {
    disarm();
    armedEpochRef.current = epoch;
    setArmed(true);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setArmed(false);
    }, CHORD_TIMEOUT_MS);
  };

  useEffect(() => {
    if (!enabled) disarm();
  }, [enabled]);
  useEffect(() => {
    if (epoch !== null && epoch !== armedEpochRef.current) disarm();
  }, [epoch]);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  return { armed, isArmed, arm, disarm };
}
