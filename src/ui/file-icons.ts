import path from "node:path";

import type { FileIconMode } from "../store/local-config.js";

interface IconPair {
  /** Nerd Font private-use glyph. */
  nerd: string;
  /** Single-width BMP fallback that renders without a Nerd Font. */
  unicode: string;
}

const GENERIC: IconPair = { nerd: "", unicode: "▪" };
const FOLDER: IconPair = { nerd: "", unicode: "▸" };

const TS: IconPair = { nerd: "", unicode: "τ" };
const JS: IconPair = { nerd: "", unicode: "ƒ" };
const REACT_TS: IconPair = { nerd: "", unicode: "τ" };
const REACT_JS: IconPair = { nerd: "", unicode: "ƒ" };
const YAML: IconPair = { nerd: "", unicode: "≡" };

const BY_EXTENSION: Readonly<Record<string, IconPair>> = {
  ".py": { nerd: "", unicode: "π" },
  ".md": { nerd: "", unicode: "¶" },
  ".ts": TS,
  ".tsx": REACT_TS,
  ".js": JS,
  ".jsx": REACT_JS,
  ".json": { nerd: "", unicode: "§" },
  ".sh": { nerd: "", unicode: "$" },
  ".rs": { nerd: "", unicode: "ρ" },
  ".go": { nerd: "", unicode: "γ" },
  ".css": { nerd: "", unicode: "#" },
  ".html": { nerd: "", unicode: "‹" },
  ".yml": YAML,
  ".yaml": YAML,
};

/** Icon (no trailing space) for a path, or `""` when icons are off. */
export function iconForPath(
  filePath: string,
  mode: FileIconMode,
  isDir: boolean = false,
): string {
  if (mode === "off") {
    return "";
  }
  const pair = isDir
    ? FOLDER
    : (Object.hasOwn(BY_EXTENSION, path.extname(filePath).toLowerCase())
        ? BY_EXTENSION[path.extname(filePath).toLowerCase()]
        : undefined) ?? GENERIC;
  return mode === "nerd" ? pair.nerd : pair.unicode;
}
