import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useStdin, type DOMElement } from "ink";
import { MASCOT_ACTIVE_FRAMES, MASCOT_SPRITES } from "./sprites.generated.js";
import type { MascotState } from "../types/acp.js";
import {
  AnimationClock,
  sharedAnimationClock,
  useAnimationTick,
} from "../ui/animation-clock.js";
import {
  extractSgrMouseClicks,
  supportsTruecolor,
  type MouseClick,
} from "../ui/terminal.js";

export { supportsTruecolor };

/** Duration (in animation clock ticks) of the click-triggered flowing-gas burst (~2 s at 120 ms/tick). */
export const MASCOT_CLICK_BURST_TICKS = 16;

/** Below this width the mascot is hidden everywhere. */
export const MASCOT_MIN_COLUMNS = 70;

export type MascotVariant = "full" | "small";

export interface BoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MascotProps {
  state: MascotState;
  /** `full` = whole 34×24 sprite (welcome screen); `small` = 18×13 small genie (header). */
  variant?: MascotVariant;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
  /** Shared animation clock (defaults to `sharedAnimationClock`). */
  clock?: AnimationClock;
}

/**
 * Compute the 0-based layout bounding box of an Ink DOMElement by walking
 * `parentNode` up to the root, summing Yoga offsets and subtracting ancestor
 * `contentOffsetX`/`contentOffsetY` scroll offsets.
 */
export function getAbsoluteBoxRect(node: DOMElement | null): BoxRect | null {
  if (!node?.yogaNode) {
    return null;
  }

  let left = node.yogaNode.getComputedLeft();
  let top = node.yogaNode.getComputedTop();
  const width = node.yogaNode.getComputedWidth();
  const height = node.yogaNode.getComputedHeight();

  let current = node.parentNode;
  while (current) {
    if (current.yogaNode) {
      left += current.yogaNode.getComputedLeft();
      top += current.yogaNode.getComputedTop();
    }
    const offsetX = current.style?.contentOffsetX;
    if (typeof offsetX === "number" && Number.isFinite(offsetX)) {
      left -= offsetX;
    }
    const offsetY = current.style?.contentOffsetY;
    if (typeof offsetY === "number" && Number.isFinite(offsetY)) {
      top -= offsetY;
    }
    current = current.parentNode;
  }

  return { left, top, width, height };
}

/**
 * Return true if a 1-based SGR mouse click falls inside a 0-based BoxRect.
 */
export function isClickInsideRect(click: MouseClick, rect: BoxRect): boolean {
  const x = click.x - 1;
  const y = click.y - 1;
  return (
    x >= rect.left &&
    x < rect.left + rect.width &&
    y >= rect.top &&
    y < rect.top + rect.height
  );
}

/**
 * Render the pixel-art genie mascot (half-block cells at the sprite's native
 * resolution) for the active session's MascotState.
 */
export function Mascot({
  state,
  variant = "small",
  mouseEnabled = false,
  clock = sharedAnimationClock,
}: MascotProps): React.JSX.Element {
  const boxRef = useRef<DOMElement>(null);
  const { stdin } = useStdin();
  const [clickBurstEndTick, setClickBurstEndTick] = useState<number | null>(null);

  const truecolor = supportsTruecolor();
  const stateEntry = (MASCOT_SPRITES[state] ?? MASCOT_SPRITES.idle)[variant];
  const activeEntry = MASCOT_ACTIVE_FRAMES[variant];
  const stateFrames = truecolor ? stateEntry.truecolor : stateEntry.ansi256;
  const activeFrames = truecolor ? activeEntry.truecolor : activeEntry.ansi256;

  const isWorkingState = state === "working" || state === "thinking";
  const wantSubscription =
    (isWorkingState || clickBurstEndTick !== null) && activeFrames.length > 1;
  const tick = useAnimationTick(wantSubscription, clock);

  const clickBurstActive =
    clickBurstEndTick !== null && tick < clickBurstEndTick;
  const shouldAnimate =
    (isWorkingState || clickBurstActive) &&
    activeFrames.length > 1 &&
    clock.isEnabled();

  useEffect(() => {
    if (clickBurstEndTick !== null && tick >= clickBurstEndTick) {
      setClickBurstEndTick(null);
    }
  }, [clickBurstEndTick, tick]);

  useEffect(() => {
    if (!mouseEnabled || !stdin || !clock.isEnabled() || activeFrames.length <= 1) {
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
        setClickBurstEndTick(clock.getTick() + MASCOT_CLICK_BURST_TICKS);
      }
    };
    stdin.on("data", onData);
    return () => {
      stdin.off("data", onData);
    };
  }, [mouseEnabled, stdin, clock, activeFrames.length]);

  const frames = shouldAnimate ? activeFrames : stateFrames;
  const frameIndex = shouldAnimate ? tick % frames.length : 0;
  const activeFrame = frames[frameIndex] ?? "";
  const lines = activeFrame.split("\n");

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
