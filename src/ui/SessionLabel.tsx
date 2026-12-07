import React from "react";
import { Text } from "ink";
import {
  getSessionPillForeground,
  resolveValidSessionColor,
} from "./session-colors.js";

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
      color={selected ? "cyan" : undefined}
      dimColor={isPlaceholder}
    >
      {text}
    </Text>
  );
}
