import { useRef } from "react";
import { useApp, useInput, useStdout } from "ink";
import { suspendToShell, type TerminalModes } from "../terminal-suspend.js";

const SUSPENDED_LINE = "Supergravity suspended. Type fg to resume.\r\n";
const SUSPENDED_TURN_LINE =
  "Supergravity suspended. agy is paused too, so running turns wait. Type fg to resume.\r\n";

/** Ctrl+Z, wherever focus is: suspend to the shell, or say why it can't. */
export function useSuspendKey(
  modes: TerminalModes | undefined,
  hasRunningTurn: () => boolean,
  showNotice: (message: string) => void,
): void {
  const { suspendTerminal } = useApp();
  // Ink drops its own `write` while suspended, so the line goes to the stream itself.
  const { stdout } = useStdout();
  const busyRef = useRef(false);
  useInput((input, key) => {
    if (!key.ctrl || key.meta || key.shift || input.toLowerCase() !== "z" || busyRef.current) return;
    busyRef.current = true;
    void suspendToShell(suspendTerminal, modes, () => {
      stdout.write(hasRunningTurn() ? SUSPENDED_TURN_LINE : SUSPENDED_LINE);
    })
      .then((outcome) => {
        if (outcome === "unsupported") showNotice("Suspend isn't available on Windows");
        else if (outcome === "no-job-control") showNotice("Suspend needs a shell with job control");
      })
      .catch(() => {
        showNotice("Suspend failed");
      })
      .finally(() => {
        busyRef.current = false;
      });
  });
}
