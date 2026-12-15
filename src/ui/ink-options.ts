import type { RenderOptions } from "ink";

/**
 * Ink render options: full-screen in the terminal's alternate screen buffer with the
 * cursor hidden. Ink restores the primary screen and the cursor whenever it unmounts.
 *
 * Kept in a type-only module (no runtime `ink` import) so `cli.ts` can re-export it
 * without loading Ink on `--help` or `--version`.
 */
export const INK_RENDER_OPTIONS: RenderOptions = {
  alternateScreen: true,
  incrementalRendering: true,
  // Ctrl+C is handled by <App /> (double press) so it can clear input and exit with code 130.
  exitOnCtrlC: false,
  // Lets terminals that support it send Ctrl+Shift+C as `\x1b[99;6u` (distinct from Ctrl+C).
  kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
};
