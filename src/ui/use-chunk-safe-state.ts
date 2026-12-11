import { useRef, useState } from "react";

/**
 * State that key handlers can read before the next render: Ink delivers every
 * key of one stdin chunk first, so handlers call `read()` instead of using the
 * render-time value.
 */
export function useChunkSafeState<T>(
  initial: T,
): [value: T, read: () => T, set: (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState(initial);
  const ref = useRef(initial);
  const read = (): T => ref.current;
  const set = (next: T | ((prev: T) => T)): void => {
    ref.current = typeof next === "function" ? (next as (prev: T) => T)(ref.current) : next;
    setValue(ref.current);
  };
  return [value, read, set];
}
