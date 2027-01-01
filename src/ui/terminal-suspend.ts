import type { SuspendTerminal } from "ink";

export interface TerminalModes {
  leave(): void;
  enter(): void;
  repaint?(): void;
  writeStatus?(sequence: string): boolean;
  clearStatus?(): void;
  onEnter?(listener: () => void): () => void;
}

export type SuspendOutcome = "resumed" | "no-job-control" | "unsupported";

const CONTINUE_WAIT_MS = 100;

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
