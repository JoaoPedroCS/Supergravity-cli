import { useApp, useStdout } from "ink";
import { useRef } from "react";
import { useSafeInput } from "../input-adapter.js";
import { suspendToShell, type TerminalModes } from "../terminal-suspend.js";

const SUSPENDED_LINE = "Supergravity suspended. Type fg to resume.\r\n";
const SUSPENDED_TURN_LINE = "Supergravity suspended. agy is paused too, so running turns wait. Type fg to resume.\r\n";

export function useSuspendKey(
  modes: TerminalModes | undefined,
  hasRunningTurn: () => boolean,
  showNotice: (message: string) => void,
  isInputSuppressed?: () => boolean,
): void {
  const { suspendTerminal } = useApp();
  // Ink drops its own `write` while suspended, so the line goes to the stream itself.
  const { stdout } = useStdout();
  const busyRef = useRef(false);
  useSafeInput(
    (input, key) => {
      if (!key.ctrl || key.meta || key.shift || input.toLowerCase() !== "z" || busyRef.current) return;
      busyRef.current = true;
      const release = (): void => {
        busyRef.current = false;
      };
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
        .then(release, release);
    },
    { onPaste: "ignore", ...(isInputSuppressed ? { isSuppressed: isInputSuppressed } : {}) },
  );
}
