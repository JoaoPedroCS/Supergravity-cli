import React from "react";
import { Box, Text } from "ink";
import { useTheme } from "./theme.js";

export function ErrorBanner({
  message,
  fixedHeight = true,
}: {
  message: string;
  /** Keep the banner from shrinking when the terminal is short. */
  fixedHeight?: boolean;
}): React.JSX.Element {
  const { semantic } = useTheme();
  return (
    <Box
      {...(fixedHeight ? { flexShrink: 0 } : {})}
      borderStyle="round"
      borderColor={semantic.statusError}
      paddingX={1}
    >
      <Text color={semantic.statusError}>Error: {message}</Text>
    </Box>
  );
}

export function NoSessionBanner(): React.JSX.Element {
  const { accent, semantic } = useTheme();
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={semantic.borderSubtle}
      paddingX={1}
    >
      <Text bold color={accent}>
        Supergravity
      </Text>
      <Text dimColor>
        No active session. Press ← to open Sessions or create a new one.
      </Text>
    </Box>
  );
}
