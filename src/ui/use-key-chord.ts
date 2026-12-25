import { useCallback, useEffect, useRef } from "react";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export const CHORD_TIMEOUT_MS = 1500;

export interface KeyChord {
  isArmed(): boolean;
  armed: boolean;
  arm(): void;
  disarm(): void;
}

export function useKeyChord(
  enabled: boolean,
  epoch: string | null,
  onArmedChange?: (armed: boolean) => void,
): KeyChord {
  const [armed, isArmed, setArmed] = useChunkSafeState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armedEpochRef = useRef<string | null>(null);
  const epochRef = useRef<string | null>(epoch);
  epochRef.current = epoch;
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const onArmedChangeRef = useRef(onArmedChange);
  onArmedChangeRef.current = onArmedChange;

  const disarm = useCallback((): void => {
    generationRef.current += 1;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    if (isArmed()) {
      setArmed(false);
      onArmedChangeRef.current?.(false);
    }
  }, [isArmed, setArmed]);

  const arm = useCallback((): void => {
    disarm();
    const generation = generationRef.current;
    armedEpochRef.current = epochRef.current;
    setArmed(true);
    onArmedChangeRef.current?.(true);
    timerRef.current = setTimeout(() => {
      if (!mountedRef.current || generationRef.current !== generation) {
        return;
      }
      timerRef.current = null;
      setArmed(false);
      onArmedChangeRef.current?.(false);
    }, CHORD_TIMEOUT_MS);
  }, [disarm, setArmed]);

  useEffect(() => {
    if (!enabled) disarm();
  }, [enabled, disarm]);
  useEffect(() => {
    if (epoch !== null && epoch !== armedEpochRef.current) disarm();
  }, [epoch, disarm]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, []);

  return { armed, isArmed, arm, disarm };
}
