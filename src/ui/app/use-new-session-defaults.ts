import { useCallback, useMemo, useState } from "react";
import type { NewSessionDefaults } from "../new-session.js";

/** Model/effort defaults for new sessions. Memory only: never written to `config.json`. */
export function useNewSessionDefaults(): {
  defaults: NewSessionDefaults | null;
  setDefaults(d: NewSessionDefaults | null): void;
} {
  const [defaults, setState] = useState<NewSessionDefaults | null>(null);
  const setDefaults = useCallback(
    (d: NewSessionDefaults | null) => setState(d),
    [],
  );
  return useMemo(() => ({ defaults, setDefaults }), [defaults, setDefaults]);
}
