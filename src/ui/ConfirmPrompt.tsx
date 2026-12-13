import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface ConfirmPromptProps {
  title: string;
  detail?: string;
  confirmLabel: string;
  /** Focus the confirm button first; destructive prompts leave it off so Enter cancels. */
  focusConfirm?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const CONFIRM_HINTS: readonly KeyHint[] = [
  { keys: KEYS.leftRight, action: "choose" },
  { keys: KEYS.enter, action: "select" },
  { keys: KEYS.yn, action: "" },
];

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
  const columns = useTerminalColumns();
  const busy = useRef(false);
  const [confirmFocused, readConfirmFocused, setConfirmFocused] = useChunkSafeState(focusConfirm);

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
      setConfirmFocused((focused) => !focused);
      return;
    }
    if (key.return) {
      finish(readConfirmFocused());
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

  // Border (2) + paddingX (2) + buttons ("❯ Cancel" + gap 1 + "  <label>") + gap (3).
  const buttonsWidth = 2 + cellWidth("Cancel") + 1 + 2 + cellWidth(confirmLabel);
  const hintMaxWidth = Math.max(0, columns - 4 - buttonsWidth - 3);

  return (
    <Box flexShrink={0} flexDirection="column" borderStyle="round" borderColor={semantic.statusWarning} paddingX={1}>
      <Text bold>{title}</Text>
      {detail ? <Text dimColor>{detail}</Text> : null}
      <Box gap={3}>
        <Box flexShrink={0} gap={1}>
          {button("Cancel", !confirmFocused)}
          {button(confirmLabel, confirmFocused)}
        </Box>
        <KeyHints hints={CONFIRM_HINTS} maxWidth={hintMaxWidth} />
      </Box>
    </Box>
  );
}
