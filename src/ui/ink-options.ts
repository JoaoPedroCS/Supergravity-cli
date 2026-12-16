import type { RenderOptions } from "ink";

// Type-only module so cli.ts can re-export without loading Ink on --help or --version.
export const INK_RENDER_OPTIONS: RenderOptions = {
  alternateScreen: true,
  incrementalRendering: true,
  exitOnCtrlC: false,
  // Lets terminals that support it send Ctrl+Shift+C as `\x1b[99;6u` (distinct from Ctrl+C).
  kittyKeyboard: { mode: "auto", flags: ["disambiguateEscapeCodes"] },
};
