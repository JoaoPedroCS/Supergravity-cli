import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelArtKey } from "../src/domain/models.js";

interface Rgb {
  r: number;
  g: number;
  b: number;
}

type Pixel = Rgb | null;
type PixelGrid = Pixel[][];
type ColorMode = "truecolor" | "ansi256";

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const MODEL_ART_TS_PATH = path.join(ROOT_DIR, "src", "mascot", "model-art.generated.ts");

const RESET = "\x1b[0m";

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

function sgr(mode: ColorMode, layer: "fg" | "bg", px: Rgb): string {
  const base = layer === "fg" ? 38 : 48;
  return mode === "truecolor" ? `\x1b[${base};2;${px.r};${px.g};${px.b}m` : `\x1b[${base};5;${rgbToAnsi256(px)}m`;
}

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

const MODEL_BIG_WIDTH = 64;
const MODEL_BIG_HEIGHT = 18;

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

class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly grid: PixelGrid;

  constructor(width = MODEL_BIG_WIDTH, height = MODEL_BIG_HEIGHT) {
    this.width = width;
    this.height = height;
    this.grid = Array.from({ length: height }, () => Array<Pixel>(width).fill(null));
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

  blend(x: number, y: number, color: Rgb, alpha: number): void {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (!this.inBounds(ix, iy)) return;
    const existing = this.grid[iy]![ix];
    this.grid[iy]![ix] = existing ? mixRgb(existing, color, alpha) : mixRgb({ r: 11, g: 13, b: 18 }, color, alpha);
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
            if (nx >= 0 && nx < this.width && ny >= 0 && ny < this.height && snapshot[ny]![nx] !== null) {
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

const FONT_4X7: Record<string, string[]> = {
  A: ["0110", "1001", "1001", "1111", "1001", "1001", "1001"],
  D: ["1110", "1001", "1001", "1001", "1001", "1001", "1110"],
  E: ["1111", "1000", "1000", "1110", "1000", "1000", "1111"],
  G: ["0111", "1000", "1000", "1011", "1001", "1001", "0111"],
  H: ["1001", "1001", "1001", "1111", "1001", "1001", "1001"],
  L: ["1000", "1000", "1000", "1000", "1000", "1000", "1111"],
  N: ["1001", "1101", "1111", "1011", "1001", "1001", "1001"],
  O: ["0110", "1001", "1001", "1001", "1001", "1001", "0110"],
  P: ["1110", "1001", "1001", "1110", "1000", "1000", "1000"],
  R: ["1110", "1001", "1001", "1110", "1010", "1001", "1001"],
  Y: ["1001", "1001", "0110", "0100", "0100", "0100", "0100"],
};

const FONT_5X9: Record<string, string[]> = {
  A: ["01110", "11011", "11011", "11011", "11111", "11011", "11011", "11011", "11011"],
  B: ["11110", "11011", "11011", "11011", "11110", "11011", "11011", "11011", "11110"],
  C: ["01111", "11000", "11000", "11000", "11000", "11000", "11000", "11000", "01111"],
  E: ["11111", "11000", "11000", "11000", "11110", "11000", "11000", "11000", "11111"],
  G: ["01111", "11000", "11000", "11000", "11011", "11011", "11011", "11011", "01111"],
  H: ["11011", "11011", "11011", "11011", "11111", "11011", "11011", "11011", "11011"],
  I: ["11111", "00100", "00100", "00100", "00100", "00100", "00100", "00100", "11111"],
  L: ["11000", "11000", "11000", "11000", "11000", "11000", "11000", "11000", "11111"],
  M: ["10001", "11011", "11111", "10101", "10101", "10001", "10001", "10001", "10001"],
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
  const tubeOuter = hexToRgb("#FF2E54");
  const tubeInner = hexToRgb("#FF758F");
  const tubeDark = hexToRgb("#4A0712");
  const glow = hexToRgb("#C81432");

  const mask: boolean[][] = Array.from({ length: MODEL_BIG_HEIGHT }, () => Array<boolean>(MODEL_BIG_WIDTH).fill(false));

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

  for (let y = 0; y < MODEL_BIG_HEIGHT; y++) {
    for (let x = 0; x < MODEL_BIG_WIDTH; x++) {
      if (!mask[y]![x]) continue;
      const nUp = mask[y - 1]?.[x] ?? false;
      const nDown = mask[y + 1]?.[x] ?? false;
      const nLeft = mask[y]?.[x - 1] ?? false;
      const nRight = mask[y]?.[x + 1] ?? false;
      const isEdge = !nUp || !nDown || !nLeft || !nRight;

      if (isEdge) {
        canvas.set(x, y, !nUp || !nLeft ? mixRgb(tubeOuter, tubeInner, 0.35) : tubeOuter);
      } else {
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
  const light = hexToRgb("#E2E8F0");
  const mid = hexToRgb("#94A3B8");
  const dark = hexToRgb("#475569");
  const shadow = hexToRgb("#17191E");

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
  canvas.drawLine(8, 2, 8, 8, mid);
  canvas.drawLine(8, 8, 14, 12, dark);
  canvas.drawLine(8, 8, 2, 12, mid);
  canvas.fillRect(7, 7, 3, 3, light);
  canvas.set(8, 8, mid);

  drawWord(canvas, "CARBON", FONT_5X9, 20, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return light;
    if (gy >= h - 2) return dark;
    return mid;
  });

  for (let x = 20; x <= 54; x++) {
    canvas.set(x, 14, x % 2 === 0 ? dark : shadow);
  }
  canvas.addOuterGlow(mid, 1, 0.25);
}

function drawHeliumLogo(canvas: PixelCanvas): void {
  const mint = hexToRgb("#99F6E4");
  const teal = hexToRgb("#2DD4BF");
  const shadow = hexToRgb("#0D9488");

  for (let deg = 0; deg < 360; deg += 4) {
    const rad = (deg * Math.PI) / 180;
    canvas.set(10 + 7 * Math.cos(rad), 8 + 7 * Math.sin(rad), shadow);
  }
  canvas.fillRect(4, 2, 3, 3, mint);
  canvas.fillRect(14, 12, 3, 3, mint);
  canvas.fillRect(8, 6, 2, 2, mint);
  canvas.fillRect(11, 6, 2, 2, teal);
  canvas.fillRect(8, 9, 2, 2, teal);
  canvas.fillRect(11, 9, 2, 2, mint);

  drawWord(canvas, "HELIUM", FONT_5X9, 21, 4, 2, (_gx, gy, h) => {
    if (gy <= 1) return mint;
    if (gy >= h - 3) return shadow;
    return teal;
  });
}

function drawHydrogenLogo(canvas: PixelCanvas): void {
  const pureWhite = hexToRgb("#FFFFFF");
  const ice = hexToRgb("#E2F1FF");
  const corona = hexToRgb("#7FA6FF");
  const deepBlue = hexToRgb("#162336");

  const cx = 8;
  const cy = 8;
  for (let deg = 0; deg < 360; deg += 4) {
    const rad = (deg * Math.PI) / 180;
    const ex = 6.2 * Math.cos(rad);
    const ey = 2.6 * Math.sin(rad);
    const cosT = Math.cos(-0.56);
    const sinT = Math.sin(-0.56);
    const rx = cx + ex * cosT - ey * sinT;
    const ry = cy + ex * sinT + ey * cosT;
    canvas.set(rx, ry, deg % 16 === 0 ? ice : corona);

    const rx2 = cx + ex * cosT + ey * sinT;
    const ry2 = cy - ex * sinT + ey * cosT;
    canvas.set(rx2, ry2, mixRgb(corona, deepBlue, 0.35));
  }

  canvas.fillRect(cx - 1, cy - 1, 3, 3, ice);
  canvas.set(cx, cy, pureWhite);
  canvas.fillRect(12, 3, 2, 2, pureWhite);

  drawWord(canvas, "HYDROGEN", FONT_4X7, 20, 5, 1, (_gx, gy, h) => {
    if (gy === 0) return pureWhite;
    if (gy === h - 1) return mixRgb(ice, corona, 0.45);
    return ice;
  });

  canvas.addOuterGlow(corona, 2, 0.32);
}

function drawArgonLogo(canvas: PixelCanvas): void {
  const violet = hexToRgb("#A855F7");
  const lavender = hexToRgb("#DDD6FE");
  const deep = hexToRgb("#4C1D95");
  const uvBg = hexToRgb("#1F1336");

  const cx = 9;
  const cy = 8;
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = (deg * Math.PI) / 180;
    const rx = cx + 5.8 * Math.cos(rad);
    const ry = cy + 5.8 * Math.sin(rad);
    canvas.set(rx, ry, deg % 20 === 0 ? lavender : violet);
    const ix = cx + 3.2 * Math.cos(rad);
    const iy = cy + 3.2 * Math.sin(rad);
    canvas.set(ix, iy, mixRgb(violet, deep, 0.4));
  }
  canvas.fillRect(cx - 1, cy - 1, 3, 3, uvBg);
  canvas.set(cx, cy, lavender);
  canvas.set(cx - 5, cy - 4, lavender);
  canvas.set(cx + 5, cy + 4, lavender);

  drawWord(canvas, "ARGON", FONT_5X9, 21, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return lavender;
    if (gy >= h - 2) return mixRgb(violet, deep, 0.5);
    return violet;
  });

  canvas.addOuterGlow(deep, 2, 0.45);
}

function drawOrchestratorLogo(canvas: PixelCanvas, execSymbol: string, execHex: string): void {
  const gold = hexToRgb("#F5B82E");
  const goldBright = hexToRgb("#FFE680");
  const goldDim = hexToRgb("#6E5008");
  const goldFill = hexToRgb("#1E1706");

  const exec = hexToRgb(execHex);
  const execBright = mixRgb(exec, { r: 255, g: 255, b: 255 }, 0.45);
  const execDim = mixRgb(exec, { r: 11, g: 13, b: 18 }, 0.65);
  const execFill = mixRgb({ r: 11, g: 13, b: 18 }, exec, 0.14);

  canvas.fillRect(2, 2, 25, 14, goldFill);
  canvas.strokeRect(1, 1, 27, 16, gold);
  canvas.set(1, 1, goldBright);
  canvas.set(27, 1, goldBright);

  canvas.fillRect(4, 3, 2, 2, goldBright);
  canvas.drawLine(7, 3, 12, 3, goldDim);
  canvas.fillRect(14, 3, 2, 2, gold);
  canvas.drawLine(17, 3, 22, 3, goldDim);

  drawWord(canvas, "PLAN", FONT_4X7, 5, 7, 1, (_gx, gy) => (gy <= 1 ? goldBright : gold));

  canvas.drawLine(28, 8, 33, 8, gold);
  canvas.drawLine(28, 9, 33, 9, gold);
  canvas.drawLine(32, 6, 35, 8, goldBright);
  canvas.drawLine(32, 11, 35, 9, goldBright);
  canvas.set(34, 8, goldBright);
  canvas.set(34, 9, goldBright);

  canvas.fillRect(37, 2, 25, 14, execFill);
  canvas.strokeRect(36, 1, 27, 16, exec);
  canvas.set(36, 1, execBright);
  canvas.set(62, 1, execBright);

  const symWidth = execSymbol.length === 1 ? 5 : execSymbol.length * 5 + (execSymbol.length - 1);
  const symX = 36 + Math.floor((27 - symWidth) / 2);
  drawWord(canvas, execSymbol, FONT_5X9, symX, 5, 1, (_gx, gy) => (gy <= 2 ? execBright : exec));

  canvas.set(59, 3, execBright);
  canvas.set(58, 4, exec);
  canvas.set(60, 4, exec);
  canvas.set(59, 5, execDim);
}

function drawOpusLogo(canvas: PixelCanvas): void {
  const terra = hexToRgb("#E06D3B");
  const peach = hexToRgb("#FDBA8C");
  const ember = hexToRgb("#6B2409");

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

  drawWord(canvas, "OPUS", FONT_5X9, 20, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return peach;
    if (gy >= h - 2) return mixRgb(terra, ember, 0.5);
    return terra;
  });

  drawWord(canvas, "5.5", FONT_3X5, 47, 6, 1, () => mixRgb(terra, peach, 0.35));
  canvas.addOuterGlow(ember, 2, 0.45);
}

function drawSonnetLogo(canvas: PixelCanvas): void {
  const amber = hexToRgb("#F59E0B");
  const sunlit = hexToRgb("#FDE68A");
  const bronze = hexToRgb("#784504");

  canvas.drawLine(5, 3, 5, 10, sunlit);
  canvas.drawLine(11, 3, 11, 10, sunlit);
  canvas.drawLine(5, 10, 8, 12, amber);
  canvas.drawLine(11, 10, 8, 12, amber);
  canvas.drawLine(8, 12, 8, 15, bronze);
  canvas.drawLine(7, 5, 9, 5, sunlit);
  canvas.drawLine(7, 7, 9, 7, amber);
  canvas.drawLine(8, 3, 8, 9, amber);

  drawWord(canvas, "SONNET", FONT_5X9, 17, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return sunlit;
    if (gy >= h - 2) return mixRgb(amber, bronze, 0.45);
    return amber;
  });

  drawWord(canvas, "5.5", FONT_3X5, 54, 6, 1, () => mixRgb(amber, sunlit, 0.3));
  canvas.addOuterGlow(bronze, 2, 0.4);
}

function drawDefaultLogo(canvas: PixelCanvas): void {
  const blue = hexToRgb("#4285F4");
  const light = hexToRgb("#A8C7FA");
  const deep = hexToRgb("#1A4B9C");

  const cx = 10;
  const cy = 8;
  for (let dy = -5; dy <= 5; dy++) {
    const halfW = 5 - Math.abs(dy);
    for (let dx = -halfW; dx <= halfW; dx++) {
      const dist = Math.abs(dx) + Math.abs(dy);
      if (dist <= 1) {
        canvas.set(cx + dx, cy + dy, light);
      } else if (dist === 5) {
        canvas.set(cx + dx, cy + dy, dy < 0 ? light : blue);
      } else {
        canvas.set(cx + dx, cy + dy, blue);
      }
    }
  }

  drawWord(canvas, "SUPER", FONT_5X9, 22, 4, 1, (_gx, gy, h) => {
    if (gy <= 1) return light;
    if (gy >= h - 2) return deep;
    return blue;
  });

  canvas.addOuterGlow(deep, 2, 0.4);
}

const MODEL_BIG_DRAWERS: Record<ModelArtKey, (canvas: PixelCanvas) => void> = {
  neon: drawNeonWordmark,
  carbon: drawCarbonLogo,
  helium: drawHeliumLogo,
  hydrogen: drawHydrogenLogo,
  argon: drawArgonLogo,
  "orch-neon": (c) => drawOrchestratorLogo(c, "Ne", "#FF2E54"),
  "orch-carbon": (c) => drawOrchestratorLogo(c, "C", "#94A3B8"),
  "orch-argon": (c) => drawOrchestratorLogo(c, "Ar", "#A855F7"),
  opus: drawOpusLogo,
  sonnet: drawSonnetLogo,
  default: drawDefaultLogo,
};

function encodePaletteRle(grid: PixelGrid): {
  p: Array<[number, number, number]>;
  g: string;
} {
  const p: Array<[number, number, number]> = [];
  const palMap = new Map<string, number>();
  const flat: number[] = [];

  for (const row of grid) {
    for (const px of row) {
      if (!px) {
        flat.push(0);
        continue;
      }
      const key = `${px.r},${px.g},${px.b}`;
      let idx = palMap.get(key);
      if (idx === undefined) {
        p.push([px.r, px.g, px.b]);
        idx = p.length;
        if (idx > 26) {
          throw new Error(`Palette exceeded 26 colors (${idx})`);
        }
        palMap.set(key, idx);
      }
      flat.push(idx);
    }
  }

  let g = "";
  let i = 0;
  while (i < flat.length) {
    const val = flat[i]!;
    let run = 1;
    while (i + run < flat.length && flat[i + run] === val) {
      run++;
    }
    const sym = val === 0 ? "_" : String.fromCharCode(96 + val);
    g += run > 1 ? `${run}${sym}` : sym;
    i += run;
  }

  return { p, g };
}

function generateModelArtFile(): void {
  const encoded: Record<string, { p: Array<[number, number, number]>; g: string }> = {};
  for (const key of Object.keys(MODEL_BIG_DRAWERS) as ModelArtKey[]) {
    const canvas = new PixelCanvas(MODEL_BIG_WIDTH, MODEL_BIG_HEIGHT);
    MODEL_BIG_DRAWERS[key](canvas);
    encoded[key] = encodePaletteRle(canvas.grid);
  }

  const fileContents = `// This file is auto-generated by scripts/generate-mascot.ts.
// Run \`npm run generate:mascot\` to regenerate.
import { resolveModelSpec, type ModelArtKey } from "../domain/models.js";

export type { ModelArtKey };

export const MODEL_BIG_COLS = ${MODEL_BIG_WIDTH};
export const MODEL_BIG_ROWS = ${MODEL_BIG_HEIGHT / 2};
export const MODEL_NORMAL_COLS = 11;
export const MODEL_NORMAL_ROWS = 3;
export const MODEL_SMALL_COLS = 5;
export const MODEL_SMALL_ROWS = 2;

export type ModelArtColorMode = "truecolor" | "ansi256" | "none";

export interface ModelBigSprites {
  static: { truecolor: string; ansi256: string };
  pulse: { truecolor: string[]; ansi256: string[] };
}

type RgbTuple = readonly [number, number, number];
interface CompactArtEntry {
  readonly p: readonly RgbTuple[];
  readonly g: string;
}

const DATA: Record<ModelArtKey, CompactArtEntry> = ${JSON.stringify(encoded)};

const PULSE_SCALES = [1, 1.14, 1.28] as const;
const CUBE = [0, 95, 135, 175, 215, 255] as const;
const GRID_CACHE = new Map<ModelArtKey, Uint8Array>();
const LINE_CACHE = new Map<string, readonly string[]>();

function rgbToAnsi256(r: number, g: number, b: number): number {
  let bestIdx = 16;
  let bestDist = Infinity;
  for (let ri = 0; ri < 6; ri++) {
    for (let gi = 0; gi < 6; gi++) {
      for (let bi = 0; bi < 6; bi++) {
        const dr = r - CUBE[ri]!;
        const dg = g - CUBE[gi]!;
        const db = b - CUBE[bi]!;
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

function decodeGrid(key: ModelArtKey): Uint8Array {
  let grid = GRID_CACHE.get(key);
  if (grid) return grid;
  grid = new Uint8Array(MODEL_BIG_COLS * ${MODEL_BIG_HEIGHT});
  const rle = DATA[key].g;
  let pos = 0;
  let count = 0;
  for (let i = 0; i < rle.length; i++) {
    const ch = rle.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      count = count * 10 + (ch - 48);
    } else {
      const n = count || 1;
      count = 0;
      const val = ch === 95 ? 0 : ch - 96;
      grid.fill(val, pos, pos + n);
      pos += n;
    }
  }
  GRID_CACHE.set(key, grid);
  return grid;
}

function renderBigLines(key: ModelArtKey, mode: ModelArtColorMode, scaleIdx: number): readonly string[] {
  const grid = decodeGrid(key);
  const scale = PULSE_SCALES[scaleIdx] ?? 1;
  const pal = DATA[key].p;
  const colorKeys = new Array<string>(pal.length + 1);
  colorKeys[0] = "";
  for (let i = 0; i < pal.length; i++) {
    const [r0, g0, b0] = pal[i]!;
    const r = scale === 1 ? r0 : Math.min(255, Math.round(r0 * scale));
    const g = scale === 1 ? g0 : Math.min(255, Math.round(g0 * scale));
    const b = scale === 1 ? b0 : Math.min(255, Math.round(b0 * scale));
    colorKeys[i + 1] = mode === "ansi256" ? \`5;\${rgbToAnsi256(r, g, b)}\` : \`2;\${r};\${g};\${b}\`;
  }

  const lines: string[] = [];
  for (let row = 0; row < MODEL_BIG_ROWS; row++) {
    const topOff = row * 2 * MODEL_BIG_COLS;
    const botOff = topOff + MODEL_BIG_COLS;
    let line = "";
    let curFg = "";
    let curBg = "";

    const resetBg = () => {
      if (curBg) {
        line += "\\x1b[0m";
        curFg = "";
        curBg = "";
      }
    };
    const emitFg = (fk: string) => {
      if (curFg !== fk) {
        line += \`\\x1b[38;\${fk}m\`;
        curFg = fk;
      }
    };

    for (let x = 0; x < MODEL_BIG_COLS; x++) {
      const t = grid[topOff + x]!;
      const b = grid[botOff + x]!;
      if (mode === "none") {
        line += t && b ? (t === b ? "█" : "▀") : t ? "▀" : b ? "▄" : " ";
        continue;
      }
      if (!t && !b) {
        resetBg();
        line += " ";
        continue;
      }
      const fk = colorKeys[t]!;
      const bk = colorKeys[b]!;
      if (t && b && fk === bk) {
        resetBg();
        emitFg(fk);
        line += "█";
      } else if (t && !b) {
        resetBg();
        emitFg(fk);
        line += "▀";
      } else if (!t && b) {
        resetBg();
        emitFg(bk);
        line += "▄";
      } else {
        emitFg(fk);
        if (curBg !== bk) {
          line += \`\\x1b[48;\${bk}m\`;
          curBg = bk;
        }
        line += "▀";
      }
    }
    if (curFg || curBg) {
      line += "\\x1b[0m";
    }
    lines.push(line);
  }
  return Object.freeze(lines);
}

export function getModelBigArtLines(
  key: ModelArtKey,
  colorMode: ModelArtColorMode,
  frameIndex: number,
): readonly string[] {
  const safeKey = key in DATA ? key : "default";
  const norm = ((frameIndex % 4) + 4) % 4;
  const scaleIdx = colorMode === "none" ? 0 : norm === 3 ? 1 : norm;
  const cacheKey = \`\${safeKey}:\${colorMode}:\${scaleIdx}\`;
  let lines = LINE_CACHE.get(cacheKey);
  if (!lines) {
    lines = renderBigLines(safeKey, colorMode, scaleIdx);
    LINE_CACHE.set(cacheKey, lines);
  }
  return lines;
}

function makeLazySprites(key: ModelArtKey): ModelBigSprites {
  const joinFrame = (mode: "truecolor" | "ansi256", frame: number): string =>
    getModelBigArtLines(key, mode, frame).join("\\n");
  return {
    static: {
      get truecolor() {
        return joinFrame("truecolor", 0);
      },
      get ansi256() {
        return joinFrame("ansi256", 0);
      },
    },
    pulse: {
      get truecolor() {
        return [0, 1, 2, 3].map((f) => joinFrame("truecolor", f));
      },
      get ansi256() {
        return [0, 1, 2, 3].map((f) => joinFrame("ansi256", f));
      },
    },
  };
}

export const MODEL_BIG_ART: Record<ModelArtKey, ModelBigSprites> = {
  neon: makeLazySprites("neon"),
  carbon: makeLazySprites("carbon"),
  helium: makeLazySprites("helium"),
  hydrogen: makeLazySprites("hydrogen"),
  argon: makeLazySprites("argon"),
  "orch-neon": makeLazySprites("orch-neon"),
  "orch-carbon": makeLazySprites("orch-carbon"),
  "orch-argon": makeLazySprites("orch-argon"),
  opus: makeLazySprites("opus"),
  sonnet: makeLazySprites("sonnet"),
  default: makeLazySprites("default"),
};

export function resolveModelArtKey(modelId: string): ModelArtKey {
  return resolveModelSpec(modelId).artKey;
}
`;

  fs.mkdirSync(path.dirname(MODEL_ART_TS_PATH), { recursive: true });
  fs.writeFileSync(MODEL_ART_TS_PATH, fileContents, "utf8");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
  generateModelArtFile();
}
