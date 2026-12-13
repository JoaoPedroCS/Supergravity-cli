import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useStdin, type DOMElement } from "ink";
import { resolveModelSpec } from "../domain/models.js";
import type { MascotState } from "../types/acp.js";
import { AnimationClock, sharedAnimationClock, useAnimationTick } from "../ui/animation-clock.js";
import { getAbsoluteBoxRect, isClickInsideRect } from "../ui/layout-rect.js";
import { subscribeSgrMouse } from "../ui/mouse-events.js";
import { extractSgrMouseClicks, supportsTruecolor } from "../ui/terminal.js";
import { ThemeProvider, useTheme } from "../ui/theme.js";
import {
  MODEL_BIG_COLS,
  MODEL_NORMAL_COLS,
  MODEL_SMALL_COLS,
  getModelBigArtLines,
  type ModelArtColorMode,
} from "./model-art.generated.js";

export type ModelArtSize = "small" | "normal" | "big";

export interface OrchestratorArtPair {
  plannerModelId: string;
  plannerEffort?: string;
  builderModelId: string;
  builderEffort?: string;
}

export interface ModelArtProps {
  modelId: string;
  effort?: string;
  orchestratorPair?: OrchestratorArtPair;
  state: MascotState;
  size: ModelArtSize;
  columns?: number;
  mouseEnabled?: boolean;
  clock?: AnimationClock;
}

export interface ModelTileSpec {
  small: { top: string; bottom: string };
  normal: { top: string; mass: string; symbol: string; name: string };
  symbolOnly: string;
  accentHex: string;
  symbolHex?: string;
  secondaryHex?: string;
  bgHex: string;
}

/** Width (in columns) of the `normal` periodic tile (`11×3`). */
export const MODEL_TILE_NORMAL_COLS = MODEL_NORMAL_COLS;

/** Width (in columns) of the `small` compact tile (`5×2`). */
export const MODEL_TILE_SMALL_COLS = MODEL_SMALL_COLS;

/** Duration (in animation clock ticks) of the click-triggered flicker burst. */
export const MODEL_ART_CLICK_BURST_TICKS = 16;

/** Minimum terminal columns required to render the 64×9 Big logo. */
export const MODEL_ART_BIG_MIN_COLS = MODEL_BIG_COLS;

/** Below this column width, `size="big"` falls back to the plain element symbol. */
export const MODEL_ART_NORMAL_MIN_COLS = 40;

function tileSpecFromModelSpec(spec: ReturnType<typeof resolveModelSpec>): ModelTileSpec {
  return {
    small: { top: spec.tileNumber, bottom: spec.tileSymbol },
    normal: {
      top: spec.tileNormalTop,
      mass: spec.tileAtomicMass ?? "",
      symbol: spec.tileSymbol,
      name: spec.tileLabel,
    },
    symbolOnly: spec.tileSymbol,
    accentHex: spec.accentHex,
    ...(spec.symbolHex ? { symbolHex: spec.symbolHex } : {}),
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

function fitLeftRightRow(left: string, right: string, width: number): string {
  const safeLeft = left.slice(0, width);
  if (!right) {
    return safeLeft.padEnd(width, " ");
  }
  const remaining = width - safeLeft.length;
  if (remaining <= 1) {
    return safeLeft.padEnd(width, " ");
  }
  const safeRight = right.slice(0, remaining - 1);
  const gap = Math.max(1, width - safeLeft.length - safeRight.length);
  return `${safeLeft}${" ".repeat(gap)}${safeRight}`.slice(0, width);
}

function fitCompactRow(text: string, width: number): string {
  return text.slice(0, width).padEnd(width, " ");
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

const CUSTOM_ORCH_NORMAL_MIN_COLS = MODEL_NORMAL_COLS * 2 + 7;
const CUSTOM_ORCH_SMALL_MIN_COLS = MODEL_SMALL_COLS * 2 + 3;

/**
 * Render the Planner ━━▶ Executor side-by-side periodic tiles for Custom Orchestrator mode.
 */
export function CustomOrchestratorBigArt({
  pair,
  state,
  columns,
  mouseEnabled = false,
  clock = sharedAnimationClock,
}: {
  pair: OrchestratorArtPair;
  state: MascotState;
  columns?: number;
  mouseEnabled?: boolean;
  clock?: AnimationClock;
}): React.JSX.Element {
  const theme = useTheme();
  const colorDisabled = theme.colorMode === "none";
  const orchestratorSpec = useMemo(() => resolveModelSpec("orchestrator"), []);
  const arrowColor = colorDisabled
    ? undefined
    : theme.supportsTint
      ? orchestratorSpec.accentHex
      : orchestratorSpec.ansi16;

  if (columns !== undefined && columns < CUSTOM_ORCH_SMALL_MIN_COLS) {
    return (
      <Box flexShrink={0}>
        <Text color={arrowColor} bold={!colorDisabled}>
          {orchestratorSpec.tileNumber}
        </Text>
      </Box>
    );
  }

  const compact = columns !== undefined && columns < CUSTOM_ORCH_NORMAL_MIN_COLS;
  const tileSize: ModelArtSize = compact ? "small" : "normal";

  return (
    <Box flexDirection="row" alignItems="center" flexShrink={0}>
      <ThemeProvider
        modelId={pair.plannerModelId}
        effort={pair.plannerEffort}
        colorMode={theme.colorMode}
        background={theme.background}
        colorblind={theme.colorblind}
      >
        <SingleModelArt
          modelId={pair.plannerModelId}
          effort={pair.plannerEffort}
          state={state}
          size={tileSize}
          mouseEnabled={mouseEnabled}
          clock={clock}
        />
      </ThemeProvider>
      <Box paddingX={compact ? 1 : 2} flexShrink={0}>
        <Text color={arrowColor} bold={!colorDisabled}>
          {compact ? "→" : "━━▶"}
        </Text>
      </Box>
      <ThemeProvider
        modelId={pair.builderModelId}
        effort={pair.builderEffort}
        colorMode={theme.colorMode}
        background={theme.background}
        colorblind={theme.colorblind}
      >
        <SingleModelArt
          modelId={pair.builderModelId}
          effort={pair.builderEffort}
          state={state}
          size={tileSize}
          mouseEnabled={mouseEnabled}
          clock={clock}
        />
      </ThemeProvider>
    </Box>
  );
}

/**
 * Render model-specific art (Small 4×2 tile, Normal 8×3 periodic tile, Big 64×9 wordmark,
 * or Planner ━━▶ Executor pair for Custom Orchestrator) with effort-aware pulse animation,
 * click-triggered flicker, and narrow-terminal fallbacks.
 */
export function ModelArt(props: ModelArtProps): React.JSX.Element {
  if (props.orchestratorPair && props.size === "big") {
    return (
      <CustomOrchestratorBigArt
        pair={props.orchestratorPair}
        state={props.state}
        columns={props.columns}
        mouseEnabled={props.mouseEnabled}
        clock={props.clock}
      />
    );
  }
  return (
    <SingleModelArt
      {...props}
      modelId={props.orchestratorPair ? "orchestrator" : props.modelId}
      effort={props.orchestratorPair ? undefined : props.effort}
    />
  );
}

function SingleModelArt({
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
  const wantSubscription = !colorDisabled && clock.isEnabled() && (isWorkingState || clickBurstEndTick !== null);

  const tick = useAnimationTick(wantSubscription, clock);
  const clickBurstActive = clickBurstEndTick !== null && tick < clickBurstEndTick;
  const shouldAnimate = !colorDisabled && clock.isEnabled() && (isWorkingState || clickBurstActive);

  useEffect(() => {
    if (clickBurstEndTick !== null && tick >= clickBurstEndTick) {
      setClickBurstEndTick(null);
    }
  }, [clickBurstEndTick, tick]);

  useEffect(() => {
    if (!mouseEnabled || !stdin || !clock.isEnabled() || colorDisabled) {
      return undefined;
    }
    return subscribeSgrMouse(stdin, (chunk) => {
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
    });
  }, [mouseEnabled, stdin, clock, colorDisabled]);

  const modelSpec = useMemo(() => resolveModelSpec(modelId), [modelId]);
  const spec = useMemo(() => tileSpecFromModelSpec(modelSpec), [modelSpec]);
  const truecolorSupported = useMemo(() => supportsTruecolor(), []);
  const effectiveSize = resolveEffectiveSize(size, columns);

  const staticAccent = colorDisabled ? undefined : theme.supportsTint ? spec.accentHex : theme.accent;
  const pulsedAccent = colorDisabled
    ? undefined
    : shouldAnimate && theme.shimmerPalette.length > 0
      ? theme.shimmerPalette[tick % theme.shimmerPalette.length]
      : staticAccent;
  const staticSymbolFg = colorDisabled
    ? undefined
    : theme.supportsTint
      ? (spec.symbolHex ?? spec.secondaryHex ?? spec.accentHex)
      : theme.accent;
  const symbolFg =
    !colorDisabled && shouldAnimate && theme.shimmerPalette.length > 0
      ? theme.shimmerPalette[tick % theme.shimmerPalette.length]
      : staticSymbolFg;
  const bgColor = !colorDisabled && theme.supportsTint ? spec.bgHex : undefined;
  const railChar = colorDisabled ? "|" : "▎";

  if (effectiveSize === "symbol") {
    return (
      <Box ref={boxRef} flexShrink={0}>
        <Text color={symbolFg} bold={!colorDisabled}>
          {spec.symbolOnly}
        </Text>
      </Box>
    );
  }

  if (effectiveSize === "small") {
    const innerWidth = Math.max(1, MODEL_TILE_SMALL_COLS - 1);
    const topRow = fitCompactRow(spec.small.top, innerWidth);
    const bottomRow = fitCompactRow(spec.small.bottom, innerWidth);
    return (
      <Box ref={boxRef} flexDirection="column" flexShrink={0}>
        <Text wrap="truncate">
          <Text color={pulsedAccent} backgroundColor={bgColor}>
            {railChar}
          </Text>
          <Text color={staticAccent} backgroundColor={bgColor} dimColor={!colorDisabled}>
            {topRow}
          </Text>
        </Text>
        <Text wrap="truncate">
          <Text color={pulsedAccent} backgroundColor={bgColor}>
            {railChar}
          </Text>
          <Text color={symbolFg} backgroundColor={bgColor} bold={!colorDisabled}>
            {bottomRow}
          </Text>
        </Text>
      </Box>
    );
  }

  if (effectiveSize === "normal") {
    const innerWidth = Math.max(1, MODEL_TILE_NORMAL_COLS - 1);
    const topRow = fitLeftRightRow(spec.normal.top, spec.normal.mass, innerWidth);
    const symbolRow = centerTileRow(spec.normal.symbol, innerWidth);
    const nameRow = centerTileRow(spec.normal.name, innerWidth);
    return (
      <Box ref={boxRef} flexDirection="column" flexShrink={0}>
        <Text wrap="truncate">
          <Text color={pulsedAccent} backgroundColor={bgColor}>
            {railChar}
          </Text>
          <Text color={staticAccent} backgroundColor={bgColor} dimColor={!colorDisabled}>
            {topRow}
          </Text>
        </Text>
        <Text wrap="truncate">
          <Text color={pulsedAccent} backgroundColor={bgColor}>
            {railChar}
          </Text>
          <Text color={symbolFg} backgroundColor={bgColor} bold={!colorDisabled}>
            {symbolRow}
          </Text>
        </Text>
        <Text wrap="truncate">
          <Text color={pulsedAccent} backgroundColor={bgColor}>
            {railChar}
          </Text>
          <Text color={staticAccent} backgroundColor={bgColor}>
            {nameRow}
          </Text>
        </Text>
      </Box>
    );
  }

  const bigMode: ModelArtColorMode = colorDisabled ? "none" : truecolorSupported ? "truecolor" : "ansi256";
  const isHighEffort = effort === "high" || effort === "xhigh" || effort === "max";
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
