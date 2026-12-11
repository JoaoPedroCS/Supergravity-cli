import React, { useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { useTheme } from "./theme.js";

export interface ConfirmPromptProps {
  title: string;
  detail?: string;
  confirmLabel: string;
  /** Focus the confirm button first; destructive prompts leave it off so Enter cancels. */
  focusConfirm?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** A Cancel / confirm button row: ←/→ or Tab move, Enter runs the focused button, y/n and Esc are shortcuts. */
export function ConfirmPrompt({
  title,
  detail,
  confirmLabel,
  focusConfirm = false,
  onConfirm,
  onCancel,
}: ConfirmPromptProps): React.JSX.Element {
  const { semantic } = useTheme();
  const busy = useRef(false);
  const [confirmFocused, setConfirmFocusedState] = useState(focusConfirm);
  const confirmFocusedRef = useRef(focusConfirm);

  const finish = (confirm: boolean): void => {
    busy.current = true;
    if (confirm) {
      onConfirm();
    } else {
      onCancel();
    }
  };

  useInput((input, key) => {
    if (busy.current) return;
    if (key.leftArrow || key.rightArrow || key.tab) {
      confirmFocusedRef.current = !confirmFocusedRef.current;
      setConfirmFocusedState(confirmFocusedRef.current);
      return;
    }
    if (key.return) {
      finish(confirmFocusedRef.current);
      return;
    }
    if (key.escape) {
      finish(false);
      return;
    }
    if (key.ctrl || key.meta) return;
    const answer = input.toLowerCase();
    if (answer === "y" || answer === "n") {
      finish(answer === "y");
    }
  });

  const button = (label: string, focused: boolean): React.JSX.Element => (
    <Text bold={focused} color={focused ? semantic.statusWarning : undefined} dimColor={!focused}>
      {focused ? `❯ ${label}` : `  ${label}`}
    </Text>
  );

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      borderStyle="round"
      borderColor={semantic.statusWarning}
      paddingX={1}
    >
      <Text bold>{title}</Text>
      {detail ? <Text dimColor>{detail}</Text> : null}
      <Box gap={3}>
        <Box flexShrink={0} gap={1}>
          {button("Cancel", !confirmFocused)}
          {button(confirmLabel, confirmFocused)}
        </Box>
        <Text dimColor wrap="truncate-end">
          ←/→ choose · Enter select · y/n
        </Text>
      </Box>
    </Box>
  );
}
