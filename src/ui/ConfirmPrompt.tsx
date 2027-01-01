import React, { useLayoutEffect, useRef } from "react";
import { Box, Text } from "ink";
import { useSafeInput } from "./input-adapter.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

export interface ConfirmPromptProps {
  title: string;
  detail?: string;
  confirmLabel: string;
  focusConfirm?: boolean;
  instanceKey?: unknown;
  onConfirm: () => void;
  onCancel: () => void;
}

const CONFIRM_HINTS: readonly KeyHint[] = [
  { keys: KEYS.leftRight, action: "choose" },
  { keys: KEYS.enter, action: "select" },
  { keys: KEYS.yn, action: "" },
];

export function ConfirmPrompt({
  title,
  detail,
  confirmLabel,
  focusConfirm = false,
  instanceKey,
  onConfirm,
  onCancel,
}: ConfirmPromptProps): React.JSX.Element {
  const { semantic } = useTheme();
  const columns = useTerminalColumns();
  const resolvedInstanceKey = instanceKey ?? `${title}\0${detail ?? ""}\0${confirmLabel}`;
  const [confirmFocused, readConfirmFocused, setConfirmFocused] = useChunkSafeState(focusConfirm);
  const lastInstanceKeyRef = useRef(resolvedInstanceKey);

  useLayoutEffect(() => {
    if (!Object.is(lastInstanceKeyRef.current, resolvedInstanceKey)) {
      lastInstanceKeyRef.current = resolvedInstanceKey;
      setConfirmFocused(focusConfirm);
    }
  }, [resolvedInstanceKey, focusConfirm, setConfirmFocused]);

  useSafeInput(
    (input, key, { consume }) => {
      if (key.leftArrow || key.rightArrow || key.tab) {
        setConfirmFocused((focused) => !focused);
        return;
      }
      if (key.return) {
        consume();
        if (readConfirmFocused()) {
          onConfirm();
        } else {
          onCancel();
        }
        return;
      }
      if (key.escape) {
        consume();
        onCancel();
        return;
      }
      if (key.ctrl || key.meta) return;
      const answer = input.toLowerCase();
      if (answer === "y" || answer === "n") {
        consume();
        if (answer === "y") {
          onConfirm();
        } else {
          onCancel();
        }
      }
    },
    {
      onPaste: "ignore",
      singleShot: { instanceKey: resolvedInstanceKey },
    },
  );

  const button = (label: string, focused: boolean): React.JSX.Element => (
    <Text bold={focused} color={focused ? semantic.statusWarning : undefined} dimColor={!focused}>
      {focused ? `❯ ${label}` : `  ${label}`}
    </Text>
  );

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
