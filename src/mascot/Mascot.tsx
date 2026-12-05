import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { MASCOT_SPRITES } from "./sprites.generated.js";
import type { MascotState } from "../types/acp.js";

const ANIMATION_INTERVAL_MS = 450;

/** Below this width the mascot is hidden everywhere. */
export const MASCOT_MIN_COLUMNS = 70;

export type MascotVariant = "full" | "small";

export interface MascotProps {
  state: MascotState;
  /** `full` = whole 34×24 sprite (welcome screen); `small` = 18×13 small genie (header). */
  variant?: MascotVariant;
}

/**
 * Determine whether the current terminal environment advertises 24-bit truecolor support.
 */
export function supportsTruecolor(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const colorterm = env.COLORTERM?.trim().toLowerCase();
  return colorterm === "truecolor" || colorterm === "24bit";
}

/**
 * Render the pixel-art genie mascot (half-block cells at the sprite's native
 * resolution) for the active session's MascotState.
 */
export function Mascot({ state, variant = "small" }: MascotProps): React.JSX.Element {
  const entry = (MASCOT_SPRITES[state] ?? MASCOT_SPRITES.idle)[variant];
  const frames = supportsTruecolor() ? entry.truecolor : entry.ansi256;
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    setFrameIndex(0);
    if (frames.length <= 1) {
      return undefined;
    }

    const timer = setInterval(() => {
      setFrameIndex((prev) => (prev + 1) % frames.length);
    }, ANIMATION_INTERVAL_MS);

    timer.unref?.();

    return () => {
      clearInterval(timer);
    };
  }, [state, variant, frames.length]);

  const activeFrame = frames[frameIndex % frames.length] ?? "";
  const lines = activeFrame.split("\n");

  return (
    <Box flexDirection="column" flexShrink={0}>
      {lines.map((line, index) => (
        <Text key={index} wrap="truncate">
          {line}
        </Text>
      ))}
    </Box>
  );
}
