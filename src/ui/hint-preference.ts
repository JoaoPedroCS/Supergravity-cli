import { createContext, useContext } from "react";

export const HintPreference = createContext(true);

export function useShowHints(): boolean {
  return useContext(HintPreference);
}
