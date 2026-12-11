import { useInput, useStdout } from "ink";

const CLEAR_SCREEN = "\u001b[2J\u001b[H";

/** Ctrl+L wipes the terminal and repaints the current frame (Ink rewrites it after `write`). */
export function useRedraw(): void {
  const { write } = useStdout();
  useInput((input, key) => {
    if (key.ctrl && !key.meta && !key.shift && input.toLowerCase() === "l") {
      write(CLEAR_SCREEN);
    }
  });
}
