import { Box, Text } from "ink";
import React from "react";
import { useTheme } from "./theme.js";

export const SCROLLBAR_TRACK_CHAR = "│";
export const SCROLLBAR_THUMB_CHAR = "┃";

export interface ScrollbarGeometry {
  readonly visible: boolean;
  readonly height: number;
  readonly thumbStart: number;
  readonly thumbSize: number;
}

export function computeScrollbarGeometry(params: {
  total: number;
  viewport: number;
  offset: number;
  trackHeight?: number;
}): ScrollbarGeometry {
  const total = Math.max(0, Math.floor(params.total));
  const viewport = Math.max(0, Math.floor(params.viewport));
  const height = Math.max(0, Math.floor(params.trackHeight ?? viewport));
  if (height <= 0 || viewport <= 0 || total <= viewport) {
    return { visible: false, height: 0, thumbStart: 0, thumbSize: 0 };
  }
  const maxOffset = total - viewport;
  const clampedOffset = Math.max(0, Math.min(maxOffset, Math.floor(params.offset)));
  const thumbSize = Math.max(1, Math.min(height, Math.round((viewport / total) * height)));
  const travel = height - thumbSize;
  const thumbStart =
    travel === 0 || clampedOffset <= 0
      ? 0
      : clampedOffset >= maxOffset
        ? travel
        : Math.max(0, Math.min(travel, Math.round((clampedOffset / maxOffset) * travel)));

  return { visible: true, height, thumbStart, thumbSize };
}

export interface ScrollbarProps {
  total: number;
  viewport: number;
  offset: number;
  trackHeight?: number;
}

export const Scrollbar = React.memo(function Scrollbar({
  total,
  viewport,
  offset,
  trackHeight,
}: ScrollbarProps): React.JSX.Element | null {
  const { semantic, colorMode } = useTheme();
  const geometry = computeScrollbarGeometry({ total, viewport, offset, trackHeight });
  if (!geometry.visible) {
    return null;
  }
  const thumbEnd = geometry.thumbStart + geometry.thumbSize;
  const trackColor = semantic.borderSubtle;
  const thumbColor = semantic.borderStrong ?? semantic.textMuted;
  const dimTrack = colorMode !== "none" && !trackColor;

  return (
    <Box flexDirection="column" width={1} flexShrink={0}>
      {Array.from({ length: geometry.height }, (_, row) => {
        const isThumb = row >= geometry.thumbStart && row < thumbEnd;
        return (
          <Text key={row} color={isThumb ? thumbColor : trackColor} dimColor={!isThumb && dimTrack}>
            {isThumb ? SCROLLBAR_THUMB_CHAR : SCROLLBAR_TRACK_CHAR}
          </Text>
        );
      })}
    </Box>
  );
});
