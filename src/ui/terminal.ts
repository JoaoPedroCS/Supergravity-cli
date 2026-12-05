/** Erase the whole screen and move the cursor home. */
export const CLEAR_SCREEN = "\u001b[2J\u001b[H";

export interface ResizableStdout {
  columns?: number;
  rows?: number;
  write(data: string): unknown;
  prependListener(event: "resize", listener: () => void): unknown;
  off(event: "resize", listener: () => void): unknown;
}

/**
 * Clear the screen before Ink redraws on a real terminal resize, so reflowed
 * rows of the previous frame never linger. The listener is prepended so it runs
 * before Ink's own resize handler. Returns a disposer.
 */
export function installResizeClear(
  stdout: ResizableStdout,
  instance: { clear(): void },
): () => void {
  let lastColumns = stdout.columns;
  let lastRows = stdout.rows;
  const onResize = (): void => {
    if (stdout.columns === lastColumns && stdout.rows === lastRows) {
      return;
    }
    lastColumns = stdout.columns;
    lastRows = stdout.rows;
    stdout.write(CLEAR_SCREEN);
    // Reset Ink's frame bookkeeping so the next frame is drawn from the top.
    instance.clear();
  };
  stdout.prependListener("resize", onResize);
  return () => {
    stdout.off("resize", onResize);
  };
}
