import { createContext, useContext } from "react";

/** Scope routine shortcuts to the app or a draft preview. Required actions stay visible. */
export const HintPreference = createContext(true);

export function useShowHints(): boolean {
  return useContext(HintPreference);
}
