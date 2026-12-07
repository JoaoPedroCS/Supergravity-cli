import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useStdin, type DOMElement } from "ink";
import {
  MODEL_BIG_ART,
  MODEL_BIG_COLS,
  MODEL_NORMAL_COLS,
  resolveModelArtKey,
} from "./model-art.generated.js";
import { getAbsoluteBoxRect, isClickInsideRect } from "./Mascot.js";
import type { MascotState } from "../types/acp.js";
import {
  AnimationClock,
  sharedAnimationClock,
  useAnimationTick,
} from "../ui/animation-clock.js";
import { extractSgrMouseClicks, supportsTruecolor } from "../ui/terminal.js";
import { AGY_DEFAULT_BLUE, useTheme } from "../ui/theme.js";

export type ModelArtSize = "small" | "normal" | "big";

export interface ModelArtProps {
  modelId: string;
  effort?: string;
  state: MascotState;
  size: ModelArtSize;
  columns?: number;
  mouseEnabled?: boolean;
  clock?: AnimationClock;
}

export interface ModelTileSpec {
  small: { top: string; bottom: string };
  normal: { top: string; symbol: string; name: string };
  symbolOnly: string;
  accentHex: string;
  secondaryHex?: string;
  bgHex: string;
}

/** Duration (in animation clock ticks) of the click-triggered flicker burst. */
export const MODEL_ART_CLICK_BURST_TICKS = 16;

/** Minimum terminal columns required to render the 64×9 Big logo. */
export const MODEL_ART_BIG_MIN_COLS = MODEL_BIG_COLS;

/** Below this column width, `size="big"` falls back to the plain element symbol. */
export const MODEL_ART_NORMAL_MIN_COLS = 40;

const MODEL_SMALL_COLS = 4;
const EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max)$/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;

const TILE_SPECS: ReadonlyArray<{
  match: (base: string) => boolean;
  spec: ModelTileSpec;
}> = [
  {
    match: (b) => b.includes("orchestrator-neon"),
    spec: {
      small: { top: "OR", bottom: "Ne" },
      normal: { top: "ORCH", symbol: "Ne", name: "Orch·Ne" },
      symbolOnly: "Ne",
      accentHex: "#F7BC1B",
      secondaryHex: "#FF2E4D",
      bgHex: "#2B200B",
    },
  },
  {
    match: (b) => b.includes("orchestrator-argon"),
    spec: {
      small: { top: "OR", bottom: "Ar" },
      normal: { top: "ORCH", symbol: "Ar", name: "Orch·Ar" },
      symbolOnly: "Ar",
      accentHex: "#F7BC1B",
      secondaryHex: "#A970FF",
      bgHex: "#2B200B",
    },
  },
  {
    match: (b) => b.includes("orchestrator"),
    spec: {
      small: { top: "OR", bottom: "C" },
      normal: { top: "ORCH", symbol: "C", name: "Orch·C" },
      symbolOnly: "C",
      accentHex: "#F7BC1B",
      secondaryHex: "#7A8491",
      bgHex: "#2B200B",
    },
  },
  {
    match: (b) => b.includes("gemini-4-neon"),
    spec: {
      small: { top: "10", bottom: "Ne" },
      normal: { top: "10", symbol: "Ne", name: "Neon" },
      symbolOnly: "Ne",
      accentHex: "#FF2E4D",
      bgHex: "#2B0E16",
    },
  },
  {
    match: (b) => b.includes("gemini-4-carbon"),
    spec: {
      small: { top: "6", bottom: "C" },
      normal: { top: "6", symbol: "C", name: "Carbon" },
      symbolOnly: "C",
      accentHex: "#7A8491",
      bgHex: "#181C22",
    },
  },
  {
    match: (b) => b.includes("gemini-4-hydrogen"),
    spec: {
      small: { top: "1", bottom: "H" },
      normal: { top: "1", symbol: "H", name: "Hydrogen" },
      symbolOnly: "H",
      accentHex: "#EEF3FF",
      bgHex: "#1B212E",
    },
  },
  {
    match: (b) => b.includes("gemini-4-argon"),
    spec: {
      small: { top: "18", bottom: "Ar" },
      normal: { top: "18", symbol: "Ar", name: "Argon" },
      symbolOnly: "Ar",
      accentHex: "#A970FF",
      bgHex: "#221636",
    },
  },
  {
    match: (b) => b.includes("opus"),
    spec: {
      small: { top: "5.5", bottom: "Op" },
      normal: { top: "5.5", symbol: "Op", name: "Opus" },
      symbolOnly: "Op",
      accentHex: "#D9622B",
      bgHex: "#28140B",
    },
  },
  {
    match: (b) => b.includes("sonnet"),
    spec: {
      small: { top: "5.5", bottom: "So" },
      normal: { top: "5.5", symbol: "So", name: "Sonnet" },
      symbolOnly: "So",
      accentHex: "#F59E0B",
      bgHex: "#281D08",
    },
  },
  {
    match: (b) => b.includes("haiku"),
    spec: {
      small: { top: "5.5", bottom: "Ha" },
      normal: { top: "5.5", symbol: "Ha", name: "Haiku" },
      symbolOnly: "Ha",
      accentHex: "#FDBA74",
      bgHex: "#281E12",
    },
  },
];

const DEFAULT_TILE_SPEC: ModelTileSpec = {
  small: { top: "AI", bottom: "Sg" },
  normal: { top: "AI", symbol: "Sg", name: "Model" },
  symbolOnly: "Sg",
  accentHex: AGY_DEFAULT_BLUE,
  bgHex: "#101D33",
};

/**
 * Resolve the periodic-element tile metadata and palette for any model ID.
 */
export function resolveModelTileSpec(modelId: string): ModelTileSpec {
  const base = modelId.trim().toLowerCase().replace(EFFORT_SUFFIX_RE, "");
  for (const rule of TILE_SPECS) {
    if (rule.match(base)) {
      return rule.spec;
    }
  }
  return DEFAULT_TILE_SPEC;
}

function fitTileRow(text: string, width: number, leadingPad = 1): string {
  const truncated = text.slice(0, width);
  const pad = truncated.length + leadingPad <= width ? " ".repeat(leadingPad) : "";
  return `${pad}${truncated}`.padEnd(width, " ");
}

function centerTileRow(text: string, width: number): string {
  const truncated = text.slice(0, width);
  const leftPad = Math.max(0, Math.floor((width - truncated.length) / 2));
  return `${" ".repeat(leftPad)}${truncated}`.padEnd(width, " ");
}

function resolveEffectiveSize(size: ModelArtSize, columns?: number): ModelArtSize | "symbol" {
  if (size !== "big") {
    return size;
  }
  const effectiveCols = columns ?? MODEL_BIG_COLS;
  if (effectiveCols < MODEL_ART_NORMAL_MIN_COLS) {
    return "symbol";
  }
  if (effectiveCols < MODEL_ART_BIG_MIN_COLS) {
    return "normal";
  }
  return "big";
}

/**
 * Render model-specific art (Small 4×2 tile, Normal 8×3 periodic tile, or Big 64×9 wordmark)
 * with effort-aware pulse animation, click-triggered flicker, and narrow-terminal fallbacks.
 */
export function ModelArt({
  modelId,
  effort: _effort,
  state,
  size,
  columns,
  mouseEnabled = false,
  clock = sharedAnimationClock,
}: ModelArtProps): React.JSX.Element {
  const boxRef = useRef<DOMElement>(null);
  const { stdin } = useStdin();
  const theme = useTheme();
  const [clickBurstEndTick, setClickBurstEndTick] = useState<number | null>(null);

  const colorDisabled = theme.colorMode === "none";
  const isWorkingState = state === "working" || state === "thinking";
  const wantSubscription =
    !colorDisabled &&
    clock.isEnabled() &&
    (isWorkingState || clickBurstEndTick !== null);

  const tick = useAnimationTick(wantSubscription, clock);
  const clickBurstActive =
    clickBurstEndTick !== null && tick < clickBurstEndTick;
  const shouldAnimate =
    !colorDisabled &&
    clock.isEnabled() &&
    (isWorkingState || clickBurstActive);

  useEffect(() => {
    if (clickBurstEndTick !== null && tick >= clickBurstEndTick) {
      setClickBurstEndTick(null);
    }
  }, [clickBurstEndTick, tick]);

  useEffect(() => {
    if (!mouseEnabled || !stdin || !clock.isEnabled() || colorDisabled) {
      return undefined;
    }
    const onData = (raw: Buffer | string) => {
      const chunk = typeof raw === "string" ? raw : raw.toString("utf8");
      const clicks = extractSgrMouseClicks(chunk);
      if (clicks.length === 0) {
        return;
      }
      const rect = getAbsoluteBoxRect(boxRef.current);
      if (!rect) {
        return;
      }
      if (clicks.some((click) => isClickInsideRect(click, rect))) {
        setClickBurstEndTick(clock.getTick() + MODEL_ART_CLICK_BURST_TICKS);
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [mouseEnabled, stdin, clock, colorDisabled]);

  const spec = resolveModelTileSpec(modelId);
  const effectiveSize = resolveEffectiveSize(size, columns);

  const fgColor = colorDisabled
    ? undefined
    : shouldAnimate && theme.shimmerPalette.length > 0
      ? theme.shimmerPalette[tick % theme.shimmerPalette.length]
      : theme.supportsTint
        ? spec.accentHex
        : theme.accent;
  const bgColor = !colorDisabled && theme.supportsTint ? spec.bgHex : undefined;

  if (effectiveSize === "symbol") {
    return (
      <Box ref={boxRef} flexShrink={0}>
        <Text color={fgColor} bold={!colorDisabled}>
          {spec.symbolOnly}
        </Text>
      </Box>
    );
  }

  if (effectiveSize === "small") {
    const topRow = fitTileRow(spec.small.top, MODEL_SMALL_COLS);
    const bottomRow = fitTileRow(spec.small.bottom, MODEL_SMALL_COLS);
    const symbolFg =
      !colorDisabled && theme.supportsTint && spec.secondaryHex
        ? spec.secondaryHex
        : fgColor;
    return (
      <Box ref={boxRef} flexDirection="column" flexShrink={0}>
        <Text color={fgColor} backgroundColor={bgColor} dimColor={!colorDisabled} wrap="truncate">
          {topRow}
        </Text>
        <Text color={symbolFg} backgroundColor={bgColor} bold={!colorDisabled} wrap="truncate">
          {bottomRow}
        </Text>
      </Box>
    );
  }

  if (effectiveSize === "normal") {
    const topRow = fitTileRow(spec.normal.top, MODEL_NORMAL_COLS);
    const symbolRow = centerTileRow(spec.normal.symbol, MODEL_NORMAL_COLS);
    const nameRow = fitTileRow(spec.normal.name, MODEL_NORMAL_COLS);
    const symbolFg =
      !colorDisabled && theme.supportsTint && spec.secondaryHex
        ? spec.secondaryHex
        : fgColor;
    return (
      <Box ref={boxRef} flexDirection="column" flexShrink={0}>
        <Text color={fgColor} backgroundColor={bgColor} dimColor={!colorDisabled} wrap="truncate">
          {topRow}
        </Text>
        <Text color={symbolFg} backgroundColor={bgColor} bold={!colorDisabled} wrap="truncate">
          {symbolRow}
        </Text>
        <Text color={fgColor} backgroundColor={bgColor} wrap="truncate">
          {nameRow}
        </Text>
      </Box>
    );
  }

  const artKey = resolveModelArtKey(modelId);
  const bigEntry = MODEL_BIG_ART[artKey] ?? MODEL_BIG_ART.default;
  const spriteMode = supportsTruecolor() ? "truecolor" : "ansi256";
  const rawFrame = shouldAnimate
    ? (bigEntry.pulse[spriteMode][tick % bigEntry.pulse[spriteMode].length] ??
        bigEntry.static[spriteMode])
    : bigEntry.static[spriteMode];
  const frameText = colorDisabled ? rawFrame.replace(ANSI_ESCAPE_RE, "") : rawFrame;
  const lines = frameText.split("\n");

  return (
    <Box ref={boxRef} flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Text key={index} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  );
}
