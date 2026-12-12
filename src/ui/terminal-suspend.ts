import type { SuspendTerminal } from "ink";

/** The terminal modes sgy sets itself (mouse reporting, auto-wrap off), outside Ink's own. */
export interface TerminalModes {
  /** Switch them back to the terminal's defaults. */
  leave(): void;
  /** Switch them on again, unless the app has already restored the terminal for exit. */
  enter(): void;
}

export type SuspendOutcome =
  /** The job was stopped and continued (`fg`). */
  | "resumed"
  /** Nothing stopped the job (no job control, e.g. an orphaned process group). */
  | "no-job-control"
  /** Windows has no SIGTSTP. */
  | "unsupported";

/**
 * After the stop request returns, a SIGCONT that ended a real stop is already pending; this
 * only bounds the wait for its event when no stop happened.
 */
const CONTINUE_WAIT_MS = 100;

/**
 * Ctrl+Z: hand the terminal back to the shell and stop the whole foreground job, like a
 * terminal's own Ctrl+Z (which raw mode turns off). The job includes agy, so its running turns
 * pause too. Ink's `suspendTerminal` leaves its modes (alternate screen, kitty flags, raw mode,
 * bracketed paste, cursor) and redraws on return; `modes` covers sgy's own.
 */
export async function suspendToShell(
  suspendTerminal: SuspendTerminal,
  modes: TerminalModes | undefined,
  beforeStop: () => void,
): Promise<SuspendOutcome> {
  if (process.platform === "win32") return "unsupported";
  let continued = false;
  const onContinue = (): void => {
    continued = true;
  };
  process.on("SIGCONT", onContinue);
  try {
    await suspendTerminal(async () => {
      modes?.leave();
      try {
        beforeStop();
        // Group 0 is this process's group: under `npm run dev` or `npx` that also stops the
        // wrappers, so the shell gets its prompt back. A stop signal to an orphaned group is
        // discarded and this returns at once. Back in the background (`bg`), the first raw
        // mode change raises SIGTTOU, which stops the job again until `fg`.
        process.kill(0, "SIGTSTP");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, CONTINUE_WAIT_MS);
          function done(): void {
            clearTimeout(timer);
            process.off("SIGCONT", done);
            resolve();
          }
          process.on("SIGCONT", done);
        });
      } finally {
        modes?.enter();
      }
    });
  } finally {
    process.off("SIGCONT", onContinue);
  }
  // The terminal sent SIGWINCH to the shell, not to the stopped job: re-read the size.
  if (continued) process.kill(process.pid, "SIGWINCH");
  return continued ? "resumed" : "no-job-control";
}
