import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";

/**
 * Generate `src/mascot/sprites.generated.ts` from the native-resolution genie sprites.
 *
 * Both PNGs are used as is (no resizing): every vertical pair of pixels becomes one
 * terminal cell drawn with a half block, foreground = top pixel and background =
 * bottom pixel. Transparent pixels show the terminal's own background.
 */

interface Rgb {
  r: number;
  g: number;
  b: number;
}

type Pixel = Rgb | null;
type PixelGrid = Pixel[][];
type ColorMode = "truecolor" | "ansi256";

const ALPHA_THRESHOLD = 128;

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const FULL_PNG_PATH = path.join(ROOT_DIR, "Mascot-look", "genie_34x48.png");
const SMALL_PNG_PATH = path.join(ROOT_DIR, "Mascot-look", "genie_18x26.png");
const OUTPUT_TS_PATH = path.join(ROOT_DIR, "src", "mascot", "sprites.generated.ts");

const RESET = "\x1b[0m";

/**
 * Map an RGB color to the nearest xterm 256-color palette index (16..255),
 * avoiding system palette indices 0..15 whose appearance varies by terminal theme.
 */
function rgbToAnsi256({ r, g, b }: Rgb): number {
  let bestIdx = 16;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let ri = 0; ri < 6; ri++) {
    for (let gi = 0; gi < 6; gi++) {
      for (let bi = 0; bi < 6; bi++) {
        const dr = r - CUBE_LEVELS[ri]!;
        const dg = g - CUBE_LEVELS[gi]!;
        const db = b - CUBE_LEVELS[bi]!;
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = 16 + 36 * ri + 6 * gi + bi;
        }
      }
    }
  }

  for (let i = 0; i < 24; i++) {
    const gray = 8 + i * 10;
    const dist = (r - gray) ** 2 + (g - gray) ** 2 + (b - gray) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = 232 + i;
    }
  }

  return bestIdx;
}

function readPixelGrid(png: PNG): PixelGrid {
  const grid: PixelGrid = [];
  for (let y = 0; y < png.height; y++) {
    const row: Pixel[] = [];
    for (let x = 0; x < png.width; x++) {
      const idx = (y * png.width + x) * 4;
      row.push(
        png.data[idx + 3]! >= ALPHA_THRESHOLD
          ? { r: png.data[idx]!, g: png.data[idx + 1]!, b: png.data[idx + 2]! }
          : null,
      );
    }
    grid.push(row);
  }
  return grid;
}

function sgr(mode: ColorMode, layer: "fg" | "bg", px: Rgb): string {
  const base = layer === "fg" ? 38 : 48;
  return mode === "truecolor"
    ? `\x1b[${base};2;${px.r};${px.g};${px.b}m`
    : `\x1b[${base};5;${rgbToAnsi256(px)}m`;
}

/**
 * Render pixel rows as half-block cells: `▀` with fg = top and bg = bottom; a
 * transparent bottom leaves the terminal background, and a transparent top uses `▄`
 * (fg = bottom) so the top half stays the terminal background.
 */
export function renderHalfBlocks(grid: PixelGrid, mode: ColorMode): string {
  const lines: string[] = [];
  const width = grid[0]?.length ?? 0;

  for (let y = 0; y < grid.length; y += 2) {
    const top = grid[y]!;
    const bottom = grid[y + 1] ?? Array<Pixel>(width).fill(null);
    let line = "";
    let currentStyle = "";

    for (let x = 0; x < width; x++) {
      const t = top[x] ?? null;
      const b = bottom[x] ?? null;
      let style = "";
      let char = " ";
      if (t && b) {
        style = sgr(mode, "fg", t) + sgr(mode, "bg", b);
        char = "▀";
      } else if (t) {
        style = sgr(mode, "fg", t);
        char = "▀";
      } else if (b) {
        style = sgr(mode, "fg", b);
        char = "▄";
      }

      if (style !== currentStyle) {
        line += (currentStyle ? RESET : "") + style;
        currentStyle = style;
      }
      line += char;
    }

    if (currentStyle) {
      line += RESET;
    }
    lines.push(line);
  }

  return lines.join("\n");
}

function isGenieGasPixel(px: Pixel): px is Rgb {
  return px !== null && px.b > px.r + 20 && px.b >= px.g;
}

/**
 * Create a flowing-gas animation frame by horizontally rippling blue genie-gas
 * pixels in the lower swirl & wisps while keeping face, eyes, sparkles, and
 * golden lamp pixels crisp and unshifted. Phase 0 returns the original grid.
 */
function createFlowingGasFrame(grid: PixelGrid, phase: number): PixelGrid {
  if (phase === 0) {
    return grid;
  }

  const height = grid.length;
  const width = grid[0]?.length ?? 0;
  const startY = Math.floor(height * 0.37);
  const endY = Math.floor(height * 0.78);
  const next: PixelGrid = grid.map((row) => [...row]);

  for (let y = startY; y <= endY && y < height; y++) {
    const srcRow = grid[y]!;
    const dstRow = next[y]!;
    const dx = Math.round(
      Math.sin((y - startY) * 0.65 + (phase * Math.PI) / 2),
    );
    if (dx === 0) {
      continue;
    }

    // Clear original gas positions in this row before writing shifted positions.
    for (let x = 0; x < width; x++) {
      if (isGenieGasPixel(srcRow[x] ?? null)) {
        dstRow[x] = null;
      }
    }

    for (let x = 0; x < width; x++) {
      const px = srcRow[x] ?? null;
      if (!isGenieGasPixel(px)) {
        continue;
      }
      const targetX = x + dx;
      if (targetX < 0 || targetX >= width) {
        continue;
      }
      // Never overwrite non-gas pixels (e.g. gold sparkles or lamp).
      if (dstRow[targetX] === null) {
        dstRow[targetX] = px;
      } else if (dstRow[x] === null) {
        dstRow[x] = px;
      }
    }
  }

  return next;
}

const ACTIVE_FRAME_COUNT = 4;

function loadHalfBlockFrames(pngPath: string): {
  cols: number;
  rows: number;
  staticFrames: { truecolor: string[]; ansi256: string[] };
  activeFrames: { truecolor: string[]; ansi256: string[] };
} {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  const grid = readPixelGrid(png);
  const frame0Truecolor = renderHalfBlocks(grid, "truecolor");
  const frame0Ansi256 = renderHalfBlocks(grid, "ansi256");

  const activeTruecolor = [frame0Truecolor];
  const activeAnsi256 = [frame0Ansi256];
  for (let phase = 1; phase < ACTIVE_FRAME_COUNT; phase++) {
    const shifted = createFlowingGasFrame(grid, phase);
    activeTruecolor.push(renderHalfBlocks(shifted, "truecolor"));
    activeAnsi256.push(renderHalfBlocks(shifted, "ansi256"));
  }

  return {
    cols: png.width,
    rows: Math.ceil(png.height / 2),
    staticFrames: {
      truecolor: [frame0Truecolor],
      ansi256: [frame0Ansi256],
    },
    activeFrames: {
      truecolor: activeTruecolor,
      ansi256: activeAnsi256,
    },
  };
}

function generateSpritesFile(): void {
  const full = loadHalfBlockFrames(FULL_PNG_PATH);
  const small = loadHalfBlockFrames(SMALL_PNG_PATH);

  const fileContents = [
    "// This file is auto-generated by scripts/generate-mascot.ts from Mascot-look/genie_34x48.png and Mascot-look/genie_18x26.png.",
    "// Run `npm run generate:mascot` to regenerate.",
    'import type { MascotState } from "../types/acp.js";',
    "",
    "export interface MascotSpriteFrames {",
    "  truecolor: string[];",
    "  ansi256: string[];",
    "}",
    "",
    "export interface MascotStateSprites {",
    "  /** Whole 34x24 sprite, used on the welcome screen. */",
    "  full: MascotSpriteFrames;",
    "  /** Small 18x13 genie with lamp, used in the header. */",
    "  small: MascotSpriteFrames;",
    "}",
    "",
    `export const MASCOT_WIDTH = ${full.cols};`,
    `export const MASCOT_FULL_ROWS = ${full.rows};`,
    `export const MASCOT_SMALL_COLS = ${small.cols};`,
    `export const MASCOT_SMALL_ROWS = ${small.rows};`,
    "",
    `const FULL_STATIC: MascotSpriteFrames = ${JSON.stringify(full.staticFrames, null, 2)};`,
    "",
    `const SMALL_STATIC: MascotSpriteFrames = ${JSON.stringify(small.staticFrames, null, 2)};`,
    "",
    `const FULL_ACTIVE: MascotSpriteFrames = ${JSON.stringify(full.activeFrames, null, 2)};`,
    "",
    `const SMALL_ACTIVE: MascotSpriteFrames = ${JSON.stringify(small.activeFrames, null, 2)};`,
    "",
    "const STATIC_FRAMES: MascotStateSprites = { full: FULL_STATIC, small: SMALL_STATIC };",
    "",
    "export const MASCOT_ACTIVE_FRAMES: MascotStateSprites = { full: FULL_ACTIVE, small: SMALL_ACTIVE };",
    "",
    "export const MASCOT_SPRITES: Record<MascotState, MascotStateSprites> = {",
    "  idle: STATIC_FRAMES,",
    "  thinking: MASCOT_ACTIVE_FRAMES,",
    "  working: MASCOT_ACTIVE_FRAMES,",
    "  waiting_approval: STATIC_FRAMES,",
    "  waiting_input: STATIC_FRAMES,",
    "  done: STATIC_FRAMES,",
    "  error: STATIC_FRAMES,",
    "};",
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(OUTPUT_TS_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_TS_PATH, fileContents, "utf8");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
  generateSpritesFile();
}
