import { useInput, useStdout } from "ink";
import type { TerminalModes } from "../terminal-suspend.js";

const CLEAR_SCREEN = "\u001b[2J\u001b[H";

export function useRedraw(terminalModes?: TerminalModes, isInputSuppressed?: () => boolean): void {
  const { write } = useStdout();
  useInput((input, key) => {
    if (isInputSuppressed?.()) return;
    if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "l") {
      if (terminalModes?.repaint) {
        terminalModes.repaint();
      } else {
        write(CLEAR_SCREEN);
      }
    }
  });
}
