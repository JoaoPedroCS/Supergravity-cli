import { useCallback, useRef, useState } from "react";

export function useChunkSafeState<T>(
  initial: T | (() => T),
): [value: T, read: () => T, set: (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState(initial);
  const ref = useRef(value);
  const read = useCallback((): T => ref.current, []);
  const set = useCallback((next: T | ((prev: T) => T)): void => {
    ref.current = typeof next === "function" ? (next as (prev: T) => T)(ref.current) : next;
    setValue(ref.current);
  }, []);
  return [value, read, set];
}
