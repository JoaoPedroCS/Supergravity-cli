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

/** How long to wait for a SIGCONT event once the stop request returns, when nothing stopped the job. */
const CONTINUE_WAIT_MS = 100;

/**
 * Stop the whole foreground job; true once a SIGCONT continued it. Group 0 is this process's
 * group: under `npm run dev` or `npx` that also stops the wrappers, so the shell gets its
 * prompt back. A stop signal to an orphaned group is discarded and the request returns at once.
 */
async function stopJob(): Promise<boolean> {
  let onContinue!: () => void;
  const continued = new Promise<boolean>((resolve) => {
    onContinue = () => resolve(true);
  });
  // Listen before the stop: the SIGCONT that ends it arrives before kill() returns, and Node
  // keeps a signal only while it has a listener.
  process.on("SIGCONT", onContinue);
  let timer: NodeJS.Timeout | undefined;
  try {
    process.kill(0, "SIGTSTP");
    // A queued SIGCONT event is handled before an immediate, even when the loop's clock is
    // stale from the stop and this timer fires at once.
    const noStop = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => setImmediate(resolve, false), CONTINUE_WAIT_MS);
    });
    return await Promise.race([continued, noStop]);
  } finally {
    clearTimeout(timer);
    process.off("SIGCONT", onContinue);
  }
}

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
  try {
    await suspendTerminal(async () => {
      modes?.leave();
      beforeStop();
      continued = await stopJob();
    });
  } finally {
    // Only after Ink has taken raw input back: continued in the background (`bg`), that raised
    // SIGTTOU and stopped the job again until `fg`, so these modes never reach the shell.
    modes?.enter();
  }
  // The terminal sent SIGWINCH to the shell, not to the stopped job: re-read the size.
  if (continued) process.kill(process.pid, "SIGWINCH");
  return continued ? "resumed" : "no-job-control";
}
