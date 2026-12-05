import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import type { MascotState } from "../src/types/acp.js";

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

type Pixel = Rgba | null;
type PixelGrid = Pixel[][];

const SPRITE_WIDTH = 16;
const SPRITE_HEIGHT = 16;
const ALPHA_THRESHOLD = 128;

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const SOURCE_PNG_PATH = path.join(ROOT_DIR, "Mascot-look", "base.png");
const OUTPUT_TS_PATH = path.join(ROOT_DIR, "src", "mascot", "sprites.generated.ts");

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function rgbEquals(a: Rgba, b: Rgba): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b;
}

/**
 * Map an RGB color to the nearest xterm 256-color palette index (16..255),
 * avoiding system palette indices 0..15 whose appearance varies by terminal theme.
 */
function rgbToAnsi256(r: number, g: number, b: number): number {
  let bestIdx = 16;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let ri = 0; ri < 6; ri++) {
    for (let gi = 0; gi < 6; gi++) {
      for (let bi = 0; bi < 6; bi++) {
        const cr = CUBE_LEVELS[ri];
        const cg = CUBE_LEVELS[gi];
        const cb = CUBE_LEVELS[bi];
        const dr = r - cr;
        const dg = g - cg;
        const db = b - cb;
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
    const dr = r - gray;
    const dg = g - gray;
    const db = b - gray;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = 232 + i;
    }
  }

  return bestIdx;
}

/**
 * Downsample an RGBA PNG to a compact nearest-neighbor sprite grid after cropping
 * transparent margins and preserving aspect ratio.
 */
function downsamplePng(png: PNG, width: number, height: number): PixelGrid {
  let minX = png.width;
  let minY = png.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const alpha = png.data[(y * png.width + x) * 4 + 3];
      if (alpha >= ALPHA_THRESHOLD) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const grid: PixelGrid = Array.from({ length: height }, () =>
    Array<Pixel>(width).fill(null),
  );

  if (maxX < minX || maxY < minY) {
    return grid;
  }

  const boxWidth = maxX - minX + 1;
  const boxHeight = maxY - minY + 1;
  const scale = Math.min(width / boxWidth, height / boxHeight);
  const drawWidth = Math.max(1, Math.round(boxWidth * scale));
  const drawHeight = Math.max(1, Math.round(boxHeight * scale));
  const offsetX = Math.floor((width - drawWidth) / 2);
  const offsetY = Math.floor((height - drawHeight) / 2);

  for (let gy = 0; gy < drawHeight; gy++) {
    const sy = Math.min(
      maxY,
      minY + Math.floor(((gy + 0.5) / drawHeight) * boxHeight),
    );
    for (let gx = 0; gx < drawWidth; gx++) {
      const sx = Math.min(
        maxX,
        minX + Math.floor(((gx + 0.5) / drawWidth) * boxWidth),
      );
      const idx = (sy * png.width + sx) * 4;
      const a = png.data[idx + 3];
      if (a >= ALPHA_THRESHOLD) {
        grid[offsetY + gy][offsetX + gx] = {
          r: png.data[idx],
          g: png.data[idx + 1],
          b: png.data[idx + 2],
          a,
        };
      }
    }
  }

  return grid;
}

function cloneGrid(grid: PixelGrid): PixelGrid {
  return grid.map((row) => row.map((px) => (px ? { ...px } : null)));
}

function tintGrid(
  grid: PixelGrid,
  tint: { r: number; g: number; b: number },
  strength: number,
): PixelGrid {
  return grid.map((row) =>
    row.map((px) => {
      if (!px) return null;
      return {
        r: clampByte(px.r * (1 - strength) + tint.r * strength),
        g: clampByte(px.g * (1 - strength) + tint.g * strength),
        b: clampByte(px.b * (1 - strength) + tint.b * strength),
        a: px.a,
      };
    }),
  );
}

function setBadgePixels(
  grid: PixelGrid,
  coords: Array<readonly [number, number]>,
  color: Rgba,
): void {
  for (const [x, y] of coords) {
    if (y >= 0 && y < grid.length && x >= 0 && x < grid[y].length) {
      grid[y][x] = { ...color };
    }
  }
}

function buildStateGrids(base: PixelGrid): Record<MascotState, PixelGrid[]> {
  const idleGrid = cloneGrid(base);

  // Thinking: cool violet/cyan shimmer + alternating 2-pixel sparkle in upper-right
  const thinking0 = tintGrid(base, { r: 168, g: 139, b: 250 }, 0.14);
  setBadgePixels(
    thinking0,
    [
      [13, 1],
      [14, 2],
    ],
    { r: 196, g: 181, b: 253, a: 255 },
  );
  const thinking1 = tintGrid(base, { r: 125, g: 211, b: 252 }, 0.18);
  setBadgePixels(
    thinking1,
    [
      [14, 1],
      [13, 2],
      [15, 2],
    ],
    { r: 125, g: 211, b: 252, a: 255 },
  );

  // Working: energetic cyan/gold highlight + pulsing work indicator
  const working0 = tintGrid(base, { r: 56, g: 189, b: 248 }, 0.14);
  setBadgePixels(
    working0,
    [
      [13, 1],
      [14, 1],
      [13, 2],
    ],
    { r: 56, g: 189, b: 248, a: 255 },
  );
  const working1 = tintGrid(base, { r: 250, g: 204, b: 21 }, 0.12);
  setBadgePixels(
    working1,
    [
      [14, 1],
      [13, 2],
      [14, 2],
    ],
    { r: 250, g: 204, b: 21, a: 255 },
  );

  // Waiting approval: amber highlight + pulsing approval dot
  const approval0 = tintGrid(base, { r: 251, g: 191, b: 36 }, 0.18);
  setBadgePixels(
    approval0,
    [
      [13, 1],
      [14, 1],
      [13, 2],
      [14, 2],
    ],
    { r: 251, g: 191, b: 36, a: 255 },
  );
  const approval1 = tintGrid(base, { r: 245, g: 158, b: 11 }, 0.26);
  setBadgePixels(
    approval1,
    [
      [13, 1],
      [14, 2],
    ],
    { r: 254, g: 240, b: 138, a: 255 },
  );

  // Waiting input: bright teal/gold highlight + pulsing prompt indicator
  const input0 = tintGrid(base, { r: 45, g: 212, b: 191 }, 0.18);
  setBadgePixels(
    input0,
    [
      [13, 1],
      [14, 1],
      [14, 2],
      [13, 4],
    ],
    { r: 94, g: 234, b: 212, a: 255 },
  );
  const input1 = tintGrid(base, { r: 56, g: 189, b: 248 }, 0.22);
  setBadgePixels(
    input1,
    [
      [13, 1],
      [14, 1],
      [14, 2],
    ],
    { r: 250, g: 204, b: 21, a: 255 },
  );

  // Done: crisp emerald accent + check-like badge
  const done0 = tintGrid(base, { r: 74, g: 222, b: 128 }, 0.16);
  setBadgePixels(
    done0,
    [
      [12, 2],
      [13, 3],
      [14, 2],
      [15, 1],
    ],
    { r: 74, g: 222, b: 128, a: 255 },
  );

  // Error: coral/red tint + alert badge
  const error0 = tintGrid(base, { r: 248, g: 113, b: 113 }, 0.28);
  setBadgePixels(
    error0,
    [
      [13, 1],
      [13, 2],
      [13, 4],
    ],
    { r: 248, g: 113, b: 113, a: 255 },
  );

  return {
    idle: [idleGrid],
    thinking: [thinking0, thinking1],
    working: [working0, working1],
    waiting_approval: [approval0, approval1],
    waiting_input: [input0, input1],
    done: [done0],
    error: [error0],
  };
}

function renderHalfBlockFrame(grid: PixelGrid, mode: "truecolor" | "ansi256"): string {
  const rows: string[] = [];

  const formatFg = (px: Rgba): string =>
    mode === "truecolor"
      ? `\x1b[38;2;${px.r};${px.g};${px.b}m`
      : `\x1b[38;5;${rgbToAnsi256(px.r, px.g, px.b)}m`;

  const formatBg = (px: Rgba): string =>
    mode === "truecolor"
      ? `\x1b[48;2;${px.r};${px.g};${px.b}m`
      : `\x1b[48;5;${rgbToAnsi256(px.r, px.g, px.b)}m`;

  const sameRenderedColor = (a: Rgba, b: Rgba): boolean =>
    mode === "truecolor"
      ? rgbEquals(a, b)
      : rgbToAnsi256(a.r, a.g, a.b) === rgbToAnsi256(b.r, b.g, b.b);

  for (let y = 0; y < grid.length; y += 2) {
    const topRow = grid[y];
    const botRow = grid[y + 1] ?? Array<Pixel>(topRow.length).fill(null);
    let line = "";
    let hasOpenStyle = false;

    for (let x = 0; x < topRow.length; x++) {
      const top = topRow[x];
      const bot = botRow[x];

      if (!top && !bot) {
        if (hasOpenStyle) {
          line += "\x1b[0m";
          hasOpenStyle = false;
        }
        line += " ";
        continue;
      }

      if (top && bot) {
        if (sameRenderedColor(top, bot)) {
          if (hasOpenStyle) {
            line += "\x1b[0m";
          }
          line += `${formatFg(top)}█`;
          hasOpenStyle = true;
        } else {
          line += `${formatFg(top)}${formatBg(bot)}▀`;
          hasOpenStyle = true;
        }
        continue;
      }

      if (hasOpenStyle) {
        line += "\x1b[0m";
      }

      if (top) {
        line += `${formatFg(top)}▀`;
        hasOpenStyle = true;
      } else if (bot) {
        line += `${formatFg(bot)}▄`;
        hasOpenStyle = true;
      }
    }

    if (hasOpenStyle) {
      line += "\x1b[0m";
    }
    rows.push(line);
  }

  return rows.join("\n");
}

function generateSpritesFile(): void {
  const pngBuffer = fs.readFileSync(SOURCE_PNG_PATH);
  const png = PNG.sync.read(pngBuffer);
  const baseGrid = downsamplePng(png, SPRITE_WIDTH, SPRITE_HEIGHT);
  const stateGrids = buildStateGrids(baseGrid);

  const states = Object.keys(stateGrids) as MascotState[];
  const output: Record<MascotState, { truecolor: string[]; ansi256: string[] }> = {
    idle: { truecolor: [], ansi256: [] },
    thinking: { truecolor: [], ansi256: [] },
    working: { truecolor: [], ansi256: [] },
    waiting_approval: { truecolor: [], ansi256: [] },
    waiting_input: { truecolor: [], ansi256: [] },
    done: { truecolor: [], ansi256: [] },
    error: { truecolor: [], ansi256: [] },
  };

  for (const state of states) {
    const grids = stateGrids[state];
    output[state] = {
      truecolor: grids.map((grid) => renderHalfBlockFrame(grid, "truecolor")),
      ansi256: grids.map((grid) => renderHalfBlockFrame(grid, "ansi256")),
    };
  }

  const fileContents = [
    "// This file is auto-generated by scripts/generate-mascot.ts from Mascot-look/base.png.",
    "// Run `npm run generate:mascot` to regenerate.",
    'import type { MascotState } from "../types/acp.js";',
    "",
    "export interface MascotSpriteFrames {",
    "  truecolor: string[];",
    "  ansi256: string[];",
    "}",
    "",
    `export const MASCOT_FRAMES: Record<MascotState, MascotSpriteFrames> = ${JSON.stringify(output, null, 2)};`,
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(OUTPUT_TS_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_TS_PATH, fileContents, "utf8");
}

generateSpritesFile();
