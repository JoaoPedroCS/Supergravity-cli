import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdin, type DOMElement } from "ink";
import { resolveModelSpec } from "../domain/models.js";
import type { MascotState } from "../types/acp.js";
import {
  AnimationClock,
  sharedAnimationClock,
  useAnimationTick,
} from "../ui/animation-clock.js";
import { getAbsoluteBoxRect, isClickInsideRect } from "../ui/layout-rect.js";
import { extractSgrMouseClicks, supportsTruecolor } from "../ui/terminal.js";
import { useTheme } from "../ui/theme.js";
import {
  MODEL_BIG_COLS,
  MODEL_NORMAL_COLS,
  MODEL_SMALL_COLS,
  getModelBigArtLines,
  type ModelArtColorMode,
} from "./model-art.generated.js";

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

function tileSpecFromModelSpec(spec: ReturnType<typeof resolveModelSpec>): ModelTileSpec {
  return {
    small: { top: spec.tileNumber, bottom: spec.tileSymbol },
    normal: { top: spec.tileNormalTop, symbol: spec.tileSymbol, name: spec.tileLabel },
    symbolOnly: spec.tileSymbol,
    accentHex: spec.accentHex,
    ...(spec.secondaryHex ? { secondaryHex: spec.secondaryHex } : {}),
    bgHex: spec.bgHex,
  };
}

/**
 * Resolve the periodic-element tile metadata and palette for any model ID.
 */
export function resolveModelTileSpec(modelId: string): ModelTileSpec {
  return tileSpecFromModelSpec(resolveModelSpec(modelId));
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
  effort,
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

  const modelSpec = useMemo(() => resolveModelSpec(modelId), [modelId]);
  const spec = useMemo(() => tileSpecFromModelSpec(modelSpec), [modelSpec]);
  const truecolorSupported = useMemo(() => supportsTruecolor(), []);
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

  const bigMode: ModelArtColorMode = colorDisabled
    ? "none"
    : truecolorSupported
      ? "truecolor"
      : "ansi256";
  const isHighEffort =
    effort === "high" || effort === "xhigh" || effort === "max";
  const frameIndex = shouldAnimate ? (isHighEffort ? tick % 4 : tick % 2) : 0;
  const lines = getModelBigArtLines(modelSpec.artKey, bigMode, frameIndex);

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
