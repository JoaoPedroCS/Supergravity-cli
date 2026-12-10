import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";

export interface ConfirmPromptProps {
  title: string;
  detail: string;
  confirmHint: string;
  /** When true, pressing Enter confirms instead of cancelling (default: false for y/N prompts). */
  confirmOnEnter?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmPrompt({
  title,
  detail,
  confirmHint,
  confirmOnEnter = false,
  onConfirm,
  onCancel,
}: ConfirmPromptProps): React.JSX.Element {
  const { semantic } = useTheme();
  const busy = useRef(false);
  useInput((input, key) => {
    if (busy.current) return;
    if (
      (confirmOnEnter && key.return) ||
      (!key.ctrl &&
        !key.meta &&
        confirmHint.length > 0 &&
        input.toLowerCase() === confirmHint.toLowerCase())
    ) {
      busy.current = true;
      onConfirm();
      return;
    }
    if (
      key.escape ||
      (!confirmOnEnter && key.return) ||
      (!key.ctrl && !key.meta && (input === "n" || input === "N"))
    ) {
      busy.current = true;
      onCancel();
    }
  });
  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      borderStyle="round"
      borderColor={semantic.statusWarning}
      paddingX={1}
    >
      <Text bold>{title}</Text>
      <Text dimColor wrap="truncate">{detail}</Text>
    </Box>
  );
}
