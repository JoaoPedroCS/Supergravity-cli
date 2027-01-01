import { useStdout } from "ink";
import { useSafeInput } from "../input-adapter.js";
import type { TerminalModes } from "../terminal-suspend.js";

const CLEAR_SCREEN = "\u001b[2J\u001b[H";

export function useRedraw(terminalModes?: TerminalModes, isInputSuppressed?: () => boolean): void {
  const { write } = useStdout();
  useSafeInput(
    (input, key) => {
      if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "l") {
        if (terminalModes?.repaint) {
          terminalModes.repaint();
        } else {
          write(CLEAR_SCREEN);
        }
      }
    },
    { onPaste: "ignore", ...(isInputSuppressed ? { isSuppressed: isInputSuppressed } : {}) },
  );
}
