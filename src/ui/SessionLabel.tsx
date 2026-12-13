import React from "react";
import { Text } from "ink";
import { getSessionPillForeground, resolveSessionColorInk, resolveValidSessionColor } from "./session-colors.js";
import { useTheme } from "./theme.js";

export interface SessionLabelProps {
  text: string;
  color?: string;
  isPlaceholder?: boolean;
  selected?: boolean;
}

/** Session title, rendered as a background color pill when a valid color is set. */
export function SessionLabel({
  text,
  color,
  isPlaceholder = false,
  selected = false,
}: SessionLabelProps): React.JSX.Element {
  const { accent, colorMode, background } = useTheme();
  const valid = resolveValidSessionColor(color);
  if (valid) {
    if (colorMode === "none") {
      return <Text bold>{text}</Text>;
    }
    // Bold palette black is drawn bright (gray) by many terminals, so 16 colors drop bold.
    return (
      <Text
        backgroundColor={resolveSessionColorInk(valid, colorMode, background, "pill")}
        color={getSessionPillForeground(valid, colorMode, background)}
        bold={colorMode !== "ansi16"}
      >
        {` ${text} `}
      </Text>
    );
  }
  return (
    <Text bold={selected} color={selected ? accent : undefined} dimColor={isPlaceholder}>
      {text}
    </Text>
  );
}
