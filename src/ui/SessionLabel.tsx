import React from "react";
import { Text } from "ink";
import {
  getSessionPillForeground,
  resolveValidSessionColor,
} from "./session-colors.js";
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
  const { accent } = useTheme();
  const valid = resolveValidSessionColor(color);
  if (valid) {
    return (
      <Text
        backgroundColor={valid}
        color={getSessionPillForeground(valid)}
        bold
      >
        {` ${text} `}
      </Text>
    );
  }
  return (
    <Text
      bold={selected}
      color={selected ? accent : undefined}
      dimColor={isPlaceholder}
    >
      {text}
    </Text>
  );
}
