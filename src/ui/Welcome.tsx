import React, { useRef } from "react";
import { Box, Text, useBoxMetrics, type DOMElement } from "ink";
import { Mascot } from "../mascot/Mascot.js";
import { MASCOT_FULL_ROWS } from "../mascot/sprites.generated.js";
import type { MascotState } from "../types/acp.js";
import { useTheme } from "./theme.js";

export interface WelcomeProps {
  mascotState: MascotState;
  /** Whether the terminal is wide enough for the mascot at all. */
  showMascot: boolean;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
}

// Title + hint lines shown under the sprite.
const WELCOME_TEXT_ROWS = 3;

/**
 * Welcome screen for a session without messages: the full 34×24 genie sprite
 * (when it fits) above a short hint. Fills the transcript area.
 */
export function Welcome({
  mascotState,
  showMascot,
  mouseEnabled,
}: WelcomeProps): React.JSX.Element {
  const { accent } = useTheme();
  const ref = useRef<DOMElement>(null);
  const { height, hasMeasured } = useBoxMetrics(ref);
  const spriteFits = hasMeasured && height >= MASCOT_FULL_ROWS + WELCOME_TEXT_ROWS;

  return (
    <Box
      ref={ref}
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      overflow="hidden"
      alignItems="center"
      justifyContent="center"
    >
      {showMascot && spriteFits ? (
        <Mascot
          state={mascotState}
          variant="full"
          mouseEnabled={mouseEnabled}
        />
      ) : null}
      <Box marginTop={showMascot && spriteFits ? 1 : 0}>
        <Text bold color={accent}>
          Supergravity
        </Text>
      </Box>
      <Text dimColor wrap="truncate">
        Type a message to start · / for commands · /compact · ← for sessions
      </Text>
    </Box>
  );
}
