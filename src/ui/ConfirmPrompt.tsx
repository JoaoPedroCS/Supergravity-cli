import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";

export const INIT_PROMPT =
  "Inspect this repository (structure, build/test scripts, conventions, and architecture) and write or update AGENTS.md in the workspace root.";

export interface ConfirmPromptProps {
  title: string;
  detail: string;
  confirmHint: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmPrompt({
  title,
  detail,
  confirmHint,
  onConfirm,
  onCancel,
}: ConfirmPromptProps): React.JSX.Element {
  const busy = useRef(false);
  useInput((input, key) => {
    if (busy.current) return;
    if (
      !key.ctrl &&
      !key.meta &&
      confirmHint.length > 0 &&
      input.toLowerCase() === confirmHint.toLowerCase()
    ) {
      busy.current = true;
      onConfirm();
      return;
    }
    if (
      key.escape ||
      key.return ||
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
      borderColor="yellow"
      paddingX={1}
    >
      <Text bold>{title}</Text>
      <Text dimColor wrap="truncate">{detail}</Text>
    </Box>
  );
}
