import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderHalfBlocks } from "./generate-mascot.js";

interface PngInstance {
  width: number;
  data: Uint8Array;
}

interface PngCtor {
  new (opts: { width: number; height: number }): PngInstance;
  sync: { write(png: PngInstance): Uint8Array };
}

async function loadPngCtor(): Promise<PngCtor | null> {
  try {
    const mod = (await import("pngjs" as string)) as { PNG?: PngCtor };
    return mod.PNG ?? null;
  } catch {
    return null;
  }
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

type Pixel = Rgb | null;
type PixelGrid = Pixel[][];

interface ModelArtSpec {
  id: string;
  displayName: string;
  accentHex: string;
  secondaryHex?: string;
  small: {
    topText: string;
    bottomText: string;
    topColor: string;
    bottomColor: string;
    bgHex: string;
  };
  normal: {
    topText: string;
    midSegments: Array<{ text: string; color: string; bold?: boolean }>;
    bottomText: string;
    bottomColor: string;
    topColor: string;
    bgHex: string;
  };
  drawBig: (canvas: PixelCanvas) => void;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT_DIR, "Mascot-look", "models");
const GALLERY_ANSI_PATH = path.join(ROOT_DIR, "Mascot-look", "models-gallery.ansi");
const GALLERY_PNG_PATH = path.join(OUT_DIR, "gallery-big.png");

const BIG_WIDTH = 64;
const BIG_HEIGHT = 18;
const PNG_SCALE = 8;
const RESET = "\x1b[0m";

function hexToRgb(hex: string): Rgb {
  const clean = hex.replace("#", "");
  const num = parseInt(clean, 16);
  return {
    r: (num >> 16) & 0xff,
    g: (num >> 8) & 0xff,
    b: num & 0xff,
  };
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const clamped = Math.max(0, Math.min(1, t));
  return {
    r: Math.round(a.r + (b.r - a.r) * clamped),
    g: Math.round(a.g + (b.g - a.g) * clamped),
    b: Math.round(a.b + (b.b - a.b) * clamped),
  };
}

function fg(hex: string, bold = false): string {
  const { r, g, b } = hexToRgb(hex);
  return `${bold ? "\x1b[1m" : ""}\x1b[38;2;${r};${g};${b}m`;
}

function bg(hex: string): string {
  const { r, g, b } = hexToRgb(hex);
  return `\x1b[48;2;${r};${g};${b}m`;
}

class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly grid: PixelGrid;

  constructor(width = BIG_WIDTH, height = BIG_HEIGHT) {
    this.width = width;
    this.height = height;
    this.grid = Array.from({ length: height }, () =>
      Array<Pixel>(width).fill(null),
    );
  }

  inBounds(x: number, y: number): boolean {
    return x >= 0 && x < this.width && y >= 0 && y < this.height;
  }

  set(x: number, y: number, color: Rgb): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (this.inBounds(ix, iy)) {
      this.grid[iy]![ix] = color;
    }
  }

  get(x: number, y: number): Pixel {
    const ix = Math.round(x);
    const iy = Math.round(y);
    return this.inBounds(ix, iy) ? this.grid[iy]![ix]! : null;
  }

  blend(x: number, y: number, color: Rgb, alpha: number): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (!this.inBounds(ix, iy)) return;
    const existing = this.grid[iy]![ix];
    if (!existing) {
      this.grid[iy]![ix] = mixRgb({ r: 11, g: 13, b: 18 }, color, alpha);
    } else {
      this.grid[iy]![ix] = mixRgb(existing, color, alpha);
    }
  }

  fillRect(x: number, y: number, w: number, h: number, color: Rgb): void {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        this.set(x + dx, y + dy, color);
      }
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, color: Rgb): void {
    for (let dx = 0; dx < w; dx++) {
      this.set(x + dx, y, color);
      this.set(x + dx, y + h - 1, color);
    }
    for (let dy = 0; dy < h; dy++) {
      this.set(x, y + dy, color);
      this.set(x + w - 1, y + dy, color);
    }
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, color: Rgb): void {
    let cx = Math.round(x0);
    let cy = Math.round(y0);
    const tx = Math.round(x1);
    const ty = Math.round(y1);
    const dx = Math.abs(tx - cx);
    const dy = Math.abs(ty - cy);
    const sx = cx < tx ? 1 : -1;
    const sy = cy < ty ? 1 : -1;
    let err = dx - dy;

    while (true) {
      this.set(cx, cy, color);
      if (cx === tx && cy === ty) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        cx += sx;
      }
      if (e2 < dx) {
        err += dx;
        cy += sy;
      }
    }
  }

  addOuterGlow(glowColor: Rgb, radius = 2, strength = 0.42): void {
    const snapshot = this.grid.map((row) => [...row]);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        if (snapshot[y]![x] !== null) continue;
        let bestDist = Infinity;
        for (let oy = -radius; oy <= radius; oy++) {
          for (let ox = -radius; ox <= radius; ox++) {
            const nx = x + ox;
            const ny = y + oy;
            if (
              nx >= 0 &&
              nx < this.width &&
              ny >= 0 &&
              ny < this.height &&
              snapshot[ny]![nx] !== null
            ) {
              const d = Math.hypot(ox, oy);
              if (d < bestDist) bestDist = d;
            }
          }
        }
        if (bestDist <= radius) {
          const factor = strength * (1 - bestDist / (radius + 0.6));
          this.blend(x, y, glowColor, factor);
        }
      }
    }
  }
}

// 4x7 crisp pixel glyphs
const FONT_4X7: Record<string, string[]> = {
  A: ["0110", "1001", "1001", "1111", "1001", "1001", "1001"],
  B: ["1110", "1001", "1001", "1110", "1001", "1001", "1110"],
  C: ["0111", "1000", "1000", "1000", "1000", "1000", "0111"],
  D: ["1110", "1001", "1001", "1001", "1001", "1001", "1110"],
  E: ["1111", "1000", "1000", "1110", "1000", "1000", "1111"],
  F: ["1111", "1000", "1000", "1110", "1000", "1000", "1000"],
  G: ["0111", "1000", "1000", "1011", "1001", "1001", "0111"],
  H: ["1001", "1001", "1001", "1111", "1001", "1001", "1001"],
  I: ["1110", "0100", "0100", "0100", "0100", "0100", "1110"],
  L: ["1000", "1000", "1000", "1000", "1000", "1000", "1111"],
  M: ["1001", "1111", "1111", "1001", "1001", "1001", "1001"],
  N: ["1001", "1101", "1111", "1011", "1001", "1001", "1001"],
  O: ["0110", "1001", "1001", "1001", "1001", "1001", "0110"],
  P: ["1110", "1001", "1001", "1110", "1000", "1000", "1000"],
  R: ["1110", "1001", "1001", "1110", "1010", "1001", "1001"],
  S: ["0111", "1000", "1000", "0110", "0001", "0001", "1110"],
  T: ["1111", "0100", "0100", "0100", "0100", "0100", "0100"],
  U: ["1001", "1001", "1001", "1001", "1001", "1001", "0110"],
  Y: ["1001", "1001", "0110", "0100", "0100", "0100", "0100"],
};

// 5x9 chiseled/bold glyphs for main wordmarks
const FONT_5X9: Record<string, string[]> = {
  A: ["01110", "11011", "11011", "11011", "11111", "11011", "11011", "11011", "11011"],
  B: ["11110", "11011", "11011", "11011", "11110", "11011", "11011", "11011", "11110"],
  C: ["01111", "11000", "11000", "11000", "11000", "11000", "11000", "11000", "01111"],
  D: ["11110", "11011", "11011", "11011", "11011", "11011", "11011", "11011", "11110"],
  E: ["11111", "11000", "11000", "11000", "11110", "11000", "11000", "11000", "11111"],
  G: ["01111", "11000", "11000", "11000", "11011", "11011", "11011", "11011", "01111"],
  H: ["11011", "11011", "11011", "11011", "11111", "11011", "11011", "11011", "11011"],
  N: ["11001", "11101", "11101", "10111", "10111", "10011", "10011", "10011", "10011"],
  O: ["01110", "11011", "11011", "11011", "11011", "11011", "11011", "11011", "01110"],
  P: ["11110", "11011", "11011", "11011", "11110", "11000", "11000", "11000", "11000"],
  R: ["11110", "11011", "11011", "11011", "11110", "11100", "11010", "11011", "11011"],
  S: ["01111", "11000", "11000", "11000", "01110", "00011", "00011", "00011", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["11011", "11011", "11011", "11011", "11011", "11011", "11011", "11011", "01110"],
  Y: ["11011", "11011", "11011", "01110", "00100", "00100", "00100", "00100", "00100"],
  e: ["00000", "00000", "00000", "01110", "11011", "11111", "11000", "11001", "01110"],
  r: ["00000", "00000", "00000", "10110", "11011", "11000", "11000", "11000", "11000"],
};

// Compact 3x5 glyphs for small badges (like 5.5)
const FONT_3X5: Record<string, string[]> = {
  "5": ["111", "100", "111", "001", "111"],
  ".": ["0", "0", "0", "0", "1"],
};

function drawWord(
  canvas: PixelCanvas,
  text: string,
  font: Record<string, string[]>,
  x: number,
  y: number,
  gap: number,
  colorAt: (gx: number, gy: number, h: number) => Rgb,
): number {
  let cursorX = x;
  for (const ch of text) {
    const glyph = font[ch];
    if (!glyph) continue;
    const h = glyph.length;
    const w = glyph[0]!.length;
    for (let gy = 0; gy < h; gy++) {
      for (let gx = 0; gx < w; gx++) {
        if (glyph[gy]![gx] === "1") {
          canvas.set(cursorX + gx, y + gy, colorAt(gx, gy, h));
        }
      }
    }
    cursorX += w + gap;
  }
  return cursorX - gap;
}

// Large 12x14 double-tube NEON glyphs (for gemini-4-neon)
const NEON_GLYPHS: Record<string, string[]> = {
  N: [
    "111000000111",
    "111100000111",
    "111110000111",
    "110111000111",
    "110011100111",
    "110001110111",
    "110000111111",
    "110000011111",
    "110000001111",
    "110000000111",
    "110000000111",
    "110000000111",
    "110000000111",
    "110000000111",
  ],
  E: [
    "111111111111",
    "111111111111",
    "111000000000",
    "111000000000",
    "111000000000",
    "111111111100",
    "111111111100",
    "111000000000",
    "111000000000",
    "111000000000",
    "111000000000",
    "111000000000",
    "111111111111",
    "111111111111",
  ],
  O: [
    "001111111100",
    "011111111110",
    "111100001111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111000000111",
    "111100001111",
    "011111111110",
    "001111111100",
  ],
};

function drawNeonWordmark(canvas: PixelCanvas): void {
  const letters = ["N", "E", "O", "N"];
  const startX = 5;
  const startY = 2;
  const stepX = 14;
  const tubeOuter = hexToRgb("#FF2E4D");
  const tubeInner = hexToRgb("#FFB8C4");
  const tubeDark = hexToRgb("#4A0712");
  const glow = hexToRgb("#C81432");

  // First pass: paint letter masks onto a temporary boolean buffer for edge/interior tube shading
  const mask: boolean[][] = Array.from({ length: BIG_HEIGHT }, () =>
    Array<boolean>(BIG_WIDTH).fill(false),
  );

  letters.forEach((ch, idx) => {
    const glyph = NEON_GLYPHS[ch]!;
    const ox = startX + idx * stepX;
    for (let gy = 0; gy < glyph.length; gy++) {
      for (let gx = 0; gx < glyph[gy]!.length; gx++) {
        if (glyph[gy]![gx] === "1") {
          mask[startY + gy]![ox + gx] = true;
        }
      }
    }
  });

  for (let y = 0; y < BIG_HEIGHT; y++) {
    for (let x = 0; x < BIG_WIDTH; x++) {
      if (!mask[y]![x]) continue;
      const nUp = mask[y - 1]?.[x] ?? false;
      const nDown = mask[y + 1]?.[x] ?? false;
      const nLeft = mask[y]?.[x - 1] ?? false;
      const nRight = mask[y]?.[x + 1] ?? false;
      const isEdge = !nUp || !nDown || !nLeft || !nRight;

      if (isEdge) {
        // Top/left edge slightly hotter to give 3D neon glass tube feel
        canvas.set(x, y, !nUp || !nLeft ? mixRgb(tubeOuter, tubeInner, 0.35) : tubeOuter);
      } else {
        // Interior of 3px+ stroke: hot filament core or dark hollow channel
        const allDiag =
          (mask[y - 1]?.[x - 1] ?? false) &&
          (mask[y - 1]?.[x + 1] ?? false) &&
          (mask[y + 1]?.[x - 1] ?? false) &&
          (mask[y + 1]?.[x + 1] ?? false);
        canvas.set(x, y, allDiag ? tubeDark : mixRgb(tubeOuter, tubeInner, 0.72));
      }
    }
  }

  canvas.addOuterGlow(glow, 2, 0.55);
}

function drawCarbonLogo(canvas: PixelCanvas): void {
  const light = hexToRgb("#DCE4EE");
  const mid = hexToRgb("#7A8491");
  const dark = hexToRgb("#3A414C");
  const shadow = hexToRgb("#222730");

  // Left faceted hexagon emblem (centered around x=8.5, y=8.5)
  const hexPts: Array<[number, number]> = [
    [8, 2],
    [14, 5],
    [14, 12],
    [8, 15],
    [2, 12],
    [2, 5],
  ];
  for (let i = 0; i < hexPts.length; i++) {
    const [x0, y0] = hexPts[i]!;
    const [x1, y1] = hexPts[(i + 1) % hexPts.length]!;
    const edgeColor = i === 0 || i === 4 || i === 5 ? light : i === 1 ? mid : dark;
    canvas.drawLine(x0, y0, x1, y1, edgeColor);
  }
  // Inner graphene facets
  canvas.drawLine(8, 2, 8, 8, mid);
  canvas.drawLine(8, 8, 14, 12, dark);
  canvas.drawLine(8, 8, 2, 12, mid);
  canvas.fillRect(7, 7, 3, 3, light);
  canvas.set(8, 8, mid);

  // Wordmark CARBON (6 letters * 5px + 5 gaps * 1px = 35px -> x=20..54, y=4..12)
  drawWord(canvas, "CARBON", FONT_5X9, 20, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return light;
    if (gy >= h - 2) return dark;
    return mid;
  });

  // Subtle metallic underline
  for (let x = 20; x <= 54; x++) {
    canvas.set(x, 14, x % 2 === 0 ? dark : shadow);
  }
  canvas.addOuterGlow(mid, 1, 0.25);
}

function drawHydrogenLogo(canvas: PixelCanvas): void {
  const pureWhite = hexToRgb("#FFFFFF");
  const ice = hexToRgb("#EEF3FF");
  const corona = hexToRgb("#7FA6FF");
  const deepBlue = hexToRgb("#283C68");

  // Left Bohr Hydrogen atom centered at (8, 8)
  const cx = 8;
  const cy = 8;
  for (let deg = 0; deg < 360; deg += 4) {
    const rad = (deg * Math.PI) / 180;
    const ex = 6.2 * Math.cos(rad);
    const ey = 2.6 * Math.sin(rad);
    // Tilt -32 degrees
    const cosT = Math.cos(-0.56);
    const sinT = Math.sin(-0.56);
    const rx = cx + ex * cosT - ey * sinT;
    const ry = cy + ex * sinT + ey * cosT;
    canvas.set(rx, ry, deg % 16 === 0 ? ice : corona);

    // Second symmetric orbit (+32 degrees)
    const rx2 = cx + ex * cosT + ey * sinT;
    const ry2 = cy - ex * sinT + ey * cosT;
    canvas.set(rx2, ry2, mixRgb(corona, deepBlue, 0.35));
  }

  // Bright star nucleus
  canvas.fillRect(cx - 1, cy - 1, 3, 3, ice);
  canvas.set(cx, cy, pureWhite);
  // Electron dot
  canvas.fillRect(12, 3, 2, 2, pureWhite);

  // Wordmark HYDROGEN (8 * 4 + 7 * 1 = 39px -> x=20..58, y=5..11)
  drawWord(canvas, "HYDROGEN", FONT_4X7, 20, 5, 1, (_gx, gy, h) => {
    if (gy === 0) return pureWhite;
    if (gy === h - 1) return mixRgb(ice, corona, 0.45);
    return ice;
  });

  canvas.addOuterGlow(corona, 2, 0.32);
}

function drawOrchestratorLogo(
  canvas: PixelCanvas,
  execSymbol: string,
  execHex: string,
): void {
  const gold = hexToRgb("#F7BC1B");
  const goldBright = hexToRgb("#FFE680");
  const goldDim = hexToRgb("#6E5008");
  const goldFill = hexToRgb("#1E1706");

  const exec = hexToRgb(execHex);
  const execBright = mixRgb(exec, { r: 255, g: 255, b: 255 }, 0.45);
  const execDim = mixRgb(exec, { r: 11, g: 13, b: 18 }, 0.65);
  const execFill = mixRgb({ r: 11, g: 13, b: 18 }, exec, 0.14);

  // Left Planner panel: x=1..27, y=1..16 (27x16)
  canvas.fillRect(2, 2, 25, 14, goldFill);
  canvas.strokeRect(1, 1, 27, 16, gold);
  canvas.set(1, 1, goldBright);
  canvas.set(27, 1, goldBright);

  // Small planner node dots at top of left panel
  canvas.fillRect(4, 3, 2, 2, goldBright);
  canvas.drawLine(7, 3, 12, 3, goldDim);
  canvas.fillRect(14, 3, 2, 2, gold);
  canvas.drawLine(17, 3, 22, 3, goldDim);

  // PLAN wordmark inside left panel (4*4 + 3*1 = 19px -> x=5..23, y=7..13)
  drawWord(canvas, "PLAN", FONT_4X7, 5, 7, 1, (_gx, gy) =>
    gy <= 1 ? goldBright : gold,
  );

  // Center flow arrow (x=28..35, y=8..9)
  canvas.drawLine(28, 8, 33, 8, gold);
  canvas.drawLine(28, 9, 33, 9, gold);
  canvas.drawLine(32, 6, 35, 8, goldBright);
  canvas.drawLine(32, 11, 35, 9, goldBright);
  canvas.set(34, 8, goldBright);
  canvas.set(34, 9, goldBright);

  // Right Executor panel: x=36..62, y=1..16 (27x16)
  canvas.fillRect(37, 2, 25, 14, execFill);
  canvas.strokeRect(36, 1, 27, 16, exec);
  canvas.set(36, 1, execBright);
  canvas.set(62, 1, execBright);

  // Executor symbol centered in right panel
  const symWidth =
    execSymbol.length === 1 ? 5 : execSymbol.length * 5 + (execSymbol.length - 1);
  const symX = 36 + Math.floor((27 - symWidth) / 2);
  drawWord(canvas, execSymbol, FONT_5X9, symX, 5, 1, (_gx, gy) =>
    gy <= 2 ? execBright : exec,
  );

  // Subtle corner spark inside right panel
  canvas.set(59, 3, execBright);
  canvas.set(58, 4, exec);
  canvas.set(60, 4, exec);
  canvas.set(59, 5, execDim);
}

function drawOpusLogo(canvas: PixelCanvas): void {
  const terra = hexToRgb("#D9622B");
  const peach = hexToRgb("#FFB088");
  const ember = hexToRgb("#6B2409");

  // Geometric lantern / prism spark on left (x=2..16, y=2..15)
  const cx = 9;
  const cy = 8;
  for (let dy = -6; dy <= 6; dy++) {
    const halfW = 6 - Math.abs(dy);
    for (let dx = -halfW; dx <= halfW; dx++) {
      const dist = Math.abs(dx) + Math.abs(dy);
      if (dist === 6) {
        canvas.set(cx + dx, cy + dy, dy < 0 ? peach : terra);
      } else if (dist <= 2) {
        canvas.set(cx + dx, cy + dy, peach);
      } else if (dist === 4) {
        canvas.set(cx + dx, cy + dy, ember);
      } else {
        canvas.set(cx + dx, cy + dy, terra);
      }
    }
  }

  // OPUS wordmark (4*5 + 3*1 = 23px -> x=20..42, y=4..12)
  drawWord(canvas, "OPUS", FONT_5X9, 20, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return peach;
    if (gy >= h - 2) return mixRgb(terra, ember, 0.5);
    return terra;
  });

  // 5.5 badge on right (x=47..58, y=6..10)
  drawWord(canvas, "5.5", FONT_3X5, 47, 6, 1, () => mixRgb(terra, peach, 0.35));

  canvas.addOuterGlow(ember, 2, 0.45);
}

function drawSonnetLogo(canvas: PixelCanvas): void {
  const amber = hexToRgb("#F59E0B");
  const sunlit = hexToRgb("#FDE68A");
  const bronze = hexToRgb("#784504");

  // Lyrical tuning-fork / sound-wave emblem on left (x=2..15, y=2..15)
  canvas.drawLine(5, 3, 5, 10, sunlit);
  canvas.drawLine(11, 3, 11, 10, sunlit);
  canvas.drawLine(5, 10, 8, 12, amber);
  canvas.drawLine(11, 10, 8, 12, amber);
  canvas.drawLine(8, 12, 8, 15, bronze);
  // Resonant wave bars between prongs
  canvas.drawLine(7, 5, 9, 5, sunlit);
  canvas.drawLine(7, 7, 9, 7, amber);
  canvas.drawLine(8, 3, 8, 9, amber);

  // SONNET wordmark (6*5 + 5*1 = 35px -> x=17..51, y=4..12)
  drawWord(canvas, "SONNET", FONT_5X9, 17, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return sunlit;
    if (gy >= h - 2) return mixRgb(amber, bronze, 0.45);
    return amber;
  });

  // 5.5 badge on right (x=54..62, y=6..10)
  drawWord(canvas, "5.5", FONT_3X5, 54, 6, 1, () => mixRgb(amber, sunlit, 0.3));

  canvas.addOuterGlow(bronze, 2, 0.4);
}

const MODEL_SPECS: ModelArtSpec[] = [
  {
    id: "gemini-4-neon",
    displayName: "Gemini 4 Neon",
    accentHex: "#FF2E4D",
    small: {
      topText: " 10 ",
      bottomText: " Ne ",
      topColor: "#FF8FA3",
      bottomColor: "#FF2E4D",
      bgHex: "#2A0810",
    },
    normal: {
      topText: " 10     ",
      midSegments: [{ text: "   Ne   ", color: "#FF2E4D", bold: true }],
      bottomText: "  Neon  ",
      topColor: "#FF8FA3",
      bottomColor: "#FFB8C4",
      bgHex: "#2A0810",
    },
    drawBig: drawNeonWordmark,
  },
  {
    id: "gemini-4-carbon",
    displayName: "Gemini 4 Carbon",
    accentHex: "#7A8491",
    small: {
      topText: "  6 ",
      bottomText: "  C ",
      topColor: "#B6C0CC",
      bottomColor: "#DCE4EE",
      bgHex: "#181C22",
    },
    normal: {
      topText: " 6      ",
      midSegments: [{ text: "   C    ", color: "#DCE4EE", bold: true }],
      bottomText: " Carbon ",
      topColor: "#9AA4B2",
      bottomColor: "#B6C0CC",
      bgHex: "#181C22",
    },
    drawBig: drawCarbonLogo,
  },
  {
    id: "gemini-4-hydrogen",
    displayName: "Gemini 4 Hydrogen",
    accentHex: "#EEF3FF",
    small: {
      topText: "  1 ",
      bottomText: "  H ",
      topColor: "#9EB8F5",
      bottomColor: "#FFFFFF",
      bgHex: "#141D2E",
    },
    normal: {
      topText: " 1      ",
      midSegments: [{ text: "   H    ", color: "#FFFFFF", bold: true }],
      bottomText: "Hydrogen",
      topColor: "#9EB8F5",
      bottomColor: "#EEF3FF",
      bgHex: "#141D2E",
    },
    drawBig: drawHydrogenLogo,
  },
  {
    id: "gemini-pro-orchestrator-neon",
    displayName: "Orchestrator (Neon)",
    accentHex: "#F7BC1B",
    secondaryHex: "#FF2E4D",
    small: {
      topText: " OR ",
      bottomText: " Ne ",
      topColor: "#F7BC1B",
      bottomColor: "#FF2E4D",
      bgHex: "#211906",
    },
    normal: {
      topText: " ORCH   ",
      midSegments: [
        { text: "  P", color: "#F7BC1B", bold: true },
        { text: "▸", color: "#B88812" },
        { text: "Ne  ", color: "#FF2E4D", bold: true },
      ],
      bottomText: "  Neon  ",
      topColor: "#F7BC1B",
      bottomColor: "#FF8FA3",
      bgHex: "#211906",
    },
    drawBig: (c) => drawOrchestratorLogo(c, "Ne", "#FF2E4D"),
  },
  {
    id: "gemini-pro-orchestrator",
    displayName: "Orchestrator (Carbon)",
    accentHex: "#F7BC1B",
    secondaryHex: "#7A8491",
    small: {
      topText: " OR ",
      bottomText: "  C ",
      topColor: "#F7BC1B",
      bottomColor: "#DCE4EE",
      bgHex: "#211906",
    },
    normal: {
      topText: " ORCH   ",
      midSegments: [
        { text: "  P", color: "#F7BC1B", bold: true },
        { text: "▸", color: "#B88812" },
        { text: "C   ", color: "#DCE4EE", bold: true },
      ],
      bottomText: " Carbon ",
      topColor: "#F7BC1B",
      bottomColor: "#B6C0CC",
      bgHex: "#211906",
    },
    drawBig: (c) => drawOrchestratorLogo(c, "C", "#7A8491"),
  },
  {
    id: "gemini-pro-orchestrator-argon",
    displayName: "Orchestrator (Argon)",
    accentHex: "#F7BC1B",
    secondaryHex: "#A970FF",
    small: {
      topText: " OR ",
      bottomText: " Ar ",
      topColor: "#F7BC1B",
      bottomColor: "#A970FF",
      bgHex: "#211906",
    },
    normal: {
      topText: " ORCH   ",
      midSegments: [
        { text: "  P", color: "#F7BC1B", bold: true },
        { text: "▸", color: "#B88812" },
        { text: "Ar  ", color: "#A970FF", bold: true },
      ],
      bottomText: " Argon  ",
      topColor: "#F7BC1B",
      bottomColor: "#C8A4FF",
      bgHex: "#211906",
    },
    drawBig: (c) => drawOrchestratorLogo(c, "Ar", "#A970FF"),
  },
  {
    id: "claude-opus-5-5",
    displayName: "Claude Opus 5.5",
    accentHex: "#D9622B",
    small: {
      topText: " 5.5",
      bottomText: " Op ",
      topColor: "#E89368",
      bottomColor: "#FFB088",
      bgHex: "#261209",
    },
    normal: {
      topText: " 5.5    ",
      midSegments: [{ text: "   Op   ", color: "#FFB088", bold: true }],
      bottomText: "  Opus  ",
      topColor: "#D9622B",
      bottomColor: "#E89368",
      bgHex: "#261209",
    },
    drawBig: drawOpusLogo,
  },
  {
    id: "claude-sonnet-5-5",
    displayName: "Claude Sonnet 5.5",
    accentHex: "#F59E0B",
    small: {
      topText: " 5.5",
      bottomText: " So ",
      topColor: "#FBBF24",
      bottomColor: "#FDE68A",
      bgHex: "#241804",
    },
    normal: {
      topText: " 5.5    ",
      midSegments: [{ text: "   So   ", color: "#FDE68A", bold: true }],
      bottomText: " Sonnet ",
      topColor: "#F59E0B",
      bottomColor: "#FBBF24",
      bgHex: "#241804",
    },
    drawBig: drawSonnetLogo,
  },
];

function renderSmallTile(spec: ModelArtSpec): string[] {
  const { topText, bottomText, topColor, bottomColor, bgHex } = spec.small;
  const fill = bg(bgHex);
  return [
    `${fill}${fg(topColor)}${topText}${RESET}`,
    `${fill}${fg(bottomColor, true)}${bottomText}${RESET}`,
  ];
}

function renderNormalTile(spec: ModelArtSpec): string[] {
  const { topText, midSegments, bottomText, topColor, bottomColor, bgHex } =
    spec.normal;
  const fill = bg(bgHex);
  const mid = midSegments
    .map((seg) => `${fg(seg.color, Boolean(seg.bold))}${seg.text}`)
    .join("");
  return [
    `${fill}${fg(topColor)}${topText}${RESET}`,
    `${fill}${mid}${RESET}`,
    `${fill}${fg(bottomColor)}${bottomText}${RESET}`,
  ];
}

function renderMockHeader(spec: ModelArtSpec, normalLines: string[]): string[] {
  const accent = fg(spec.accentHex, true);
  const dim = fg("#8B949E");
  const info = [
    `${accent}Supergravity${RESET} ${dim}· ${spec.displayName} · high${RESET}`,
    `${dim}default mode · ~/Projects/Anti-friction${RESET}`,
    `${dim}Ctx 12% · ◔ 34% used${RESET}`,
  ];
  return normalLines.map((tileLine, i) => `  ${tileLine}  ${info[i]}`);
}

function renderGridToPng(PNG: PngCtor, grid: PixelGrid, scale = PNG_SCALE): PngInstance {
  const h = grid.length;
  const w = grid[0]?.length ?? 0;
  const png = new PNG({ width: w * scale, height: h * scale });
  const bgColor = { r: 11, g: 13, b: 18 };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = grid[y]![x] ?? bgColor;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const py = y * scale + sy;
          const pxx = x * scale + sx;
          const idx = (py * png.width + pxx) * 4;
          png.data[idx] = px.r;
          png.data[idx + 1] = px.g;
          png.data[idx + 2] = px.b;
          png.data[idx + 3] = 255;
        }
      }
    }
  }
  return png;
}

async function generateAllPreviews(): Promise<void> {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const PNG = await loadPngCtor();

  const gallerySections: string[] = [
    "Supergravity — Model Art Previews (8 active agy acp models × 3 sizes)",
    "=".repeat(72),
    "",
  ];

  const bigGrids: PixelGrid[] = [];

  for (const spec of MODEL_SPECS) {
    const smallLines = renderSmallTile(spec);
    const normalLines = renderNormalTile(spec);
    const headerLines = renderMockHeader(spec, normalLines);

    const canvas = new PixelCanvas(BIG_WIDTH, BIG_HEIGHT);
    spec.drawBig(canvas);
    bigGrids.push(canvas.grid);

    const bigAnsi = renderHalfBlocks(canvas.grid, "truecolor");

    const modelAnsi = [
      `${fg(spec.accentHex, true)}${spec.displayName}${RESET} (${spec.id})`,
      "",
      "Small (4×2):",
      ...smallLines.map((l) => `  ${l}`),
      "",
      "Normal (8×3) in header:",
      ...headerLines,
      "",
      "Big (64×9):",
      bigAnsi,
      "",
    ].join("\n");

    fs.writeFileSync(path.join(OUT_DIR, `${spec.id}.ansi`), modelAnsi, "utf8");

    if (PNG) {
      const png = renderGridToPng(PNG, canvas.grid);
      fs.writeFileSync(
        path.join(OUT_DIR, `${spec.id}-big.png`),
        PNG.sync.write(png),
      );
    }

    gallerySections.push(modelAnsi);
    gallerySections.push("-".repeat(72));
    gallerySections.push("");
  }

  fs.writeFileSync(GALLERY_ANSI_PATH, gallerySections.join("\n"), "utf8");

  if (PNG) {
    // Build stacked contact sheet PNG (8 logos with 4px padding between them)
    const padPx = 4;
    const sheetGridHeight = bigGrids.length * BIG_HEIGHT + (bigGrids.length + 1) * padPx;
    const sheetGrid: PixelGrid = Array.from({ length: sheetGridHeight }, () =>
      Array<Pixel>(BIG_WIDTH + padPx * 2).fill(null),
    );
    bigGrids.forEach((g, idx) => {
      const startY = padPx + idx * (BIG_HEIGHT + padPx);
      for (let y = 0; y < BIG_HEIGHT; y++) {
        for (let x = 0; x < BIG_WIDTH; x++) {
          sheetGrid[startY + y]![padPx + x] = g[y]![x]!;
        }
      }
    });
    const sheetPng = renderGridToPng(PNG, sheetGrid, 6);
    fs.writeFileSync(GALLERY_PNG_PATH, PNG.sync.write(sheetPng));
  } else {
    console.warn("Skipping PNG previews: optional dev package 'pngjs' is not installed.");
  }

  console.log(
    `Generated ${MODEL_SPECS.length} model previews in ${path.relative(ROOT_DIR, OUT_DIR)} and ${path.relative(ROOT_DIR, GALLERY_ANSI_PATH)}.`,
  );
}

void generateAllPreviews();
