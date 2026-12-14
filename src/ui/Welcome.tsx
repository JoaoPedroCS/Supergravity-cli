import React, { useRef } from "react";
import { Box, Text, useBoxMetrics, type DOMElement } from "ink";
import { useShowHints } from "./hint-preference.js";
import { ModelArt, type OrchestratorArtPair } from "../mascot/ModelArt.js";
import { MODEL_BIG_COLS, MODEL_BIG_ROWS, MODEL_NORMAL_ROWS } from "../mascot/model-art.generated.js";
import type { AvailableModel, MascotState } from "../types/acp.js";
import { MASCOT_MIN_COLUMNS } from "./layout-rect.js";
import { formatOrchestratorPairLabel } from "./orchestrator-display.js";
import { useTheme } from "./theme.js";

export interface WelcomeProps {
  modelId: string;
  modelName?: string;
  effort?: string;
  availableModels?: readonly AvailableModel[];
  orchestratorPair?: OrchestratorArtPair;
  workspaceName?: string;
  columns?: number;
  mascotState: MascotState;
  /** Whether the terminal is wide enough for the mascot at all. */
  showMascot: boolean;
  /** Whether SGR mouse clicks on the mascot trigger the flowing-gas burst. */
  mouseEnabled?: boolean;
  /** Repeat the model and folder; off while the header above already names them. */
  showModelLine?: boolean;
}

// Title + subtitle rows shown under the sprite.
const WELCOME_TEXT_ROWS = 3;
const WELCOME_SHORTCUT_GRID_ROWS = 3;
const WELCOME_SHORTCUT_MIN_COLS = 58;

/**
 * Welcome screen for a session without messages: the Big 64×9 model wordmark
 * (when it fits) above a contextual subtitle and compact shortcut grid.
 */
export function Welcome({
  modelId,
  modelName,
  effort,
  availableModels,
  orchestratorPair,
  workspaceName,
  columns,
  mascotState,
  showMascot,
  mouseEnabled,
  showModelLine = true,
}: WelcomeProps): React.JSX.Element {
  const { accent, dimAccent, semantic, colorMode } = useTheme();
  const ref = useRef<DOMElement>(null);
  const { height, hasMeasured } = useBoxMetrics(ref);
  const effectiveCols = columns ?? MODEL_BIG_COLS;
  const artRows = orchestratorPair ? MODEL_NORMAL_ROWS : MODEL_BIG_ROWS;
  // Block art needs color to read and the full wordmark width; otherwise the text wordmark stands alone.
  const spriteFits =
    colorMode !== "none" && effectiveCols >= MASCOT_MIN_COLUMNS && hasMeasured && height >= artRows + WELCOME_TEXT_ROWS;
  const showHints = useShowHints();
  const shortcutsFit =
    showHints &&
    hasMeasured &&
    effectiveCols >= WELCOME_SHORTCUT_MIN_COLS &&
    height >= (showMascot && spriteFits ? artRows : 0) + WELCOME_TEXT_ROWS + WELCOME_SHORTCUT_GRID_ROWS;

  const displayModel = showModelLine ? modelName || modelId : "";
  const orchestratorPairLabel =
    showModelLine && orchestratorPair ? formatOrchestratorPairLabel(orchestratorPair, availableModels) : null;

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
      {/* One centered block: on a half-row offset Yoga rounds boxes up and text down, so
          separately centered rows would overlap. */}
      <Box flexDirection="column" alignItems="center" flexShrink={0} width="100%">
        {showMascot && spriteFits ? (
          <ModelArt
            modelId={modelId}
            effort={effort}
            {...(orchestratorPair ? { orchestratorPair } : {})}
            state={mascotState}
            size="big"
            columns={columns}
            mouseEnabled={mouseEnabled}
          />
        ) : null}
        <Box marginTop={showMascot && spriteFits ? 1 : 0}>
          <Text bold color={accent}>
            Supergravity
          </Text>
        </Box>
        {orchestratorPairLabel ? (
          <Text wrap="truncate">
            <Text color={accent} bold>
              Orchestrator
            </Text>
            <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
              {" "}
              ·{" "}
            </Text>
            <Text color={dimAccent ?? accent}>{orchestratorPairLabel}</Text>
            {workspaceName ? (
              <>
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {" "}
                  ·{" "}
                </Text>
                <Text color={semantic.textMuted}>{workspaceName}</Text>
              </>
            ) : null}
          </Text>
        ) : displayModel ? (
          <Text wrap="truncate">
            <Text color={accent}>{displayModel}</Text>
            {effort ? (
              <>
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {" "}
                  ·{" "}
                </Text>
                <Text color={dimAccent ?? accent}>{effort}</Text>
              </>
            ) : null}
            {workspaceName ? (
              <>
                <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                  {" "}
                  ·{" "}
                </Text>
                <Text color={semantic.textMuted}>{workspaceName}</Text>
              </>
            ) : null}
          </Text>
        ) : showHints ? (
          <Text color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate">
            Type a message to start · / for commands · ← for sessions
          </Text>
        ) : null}
        {shortcutsFit ? (
          <Box flexDirection="column" marginTop={1}>
            <Text wrap="truncate">
              <Text color={accent}>/model </Text>
              <Text color={semantic.textMuted}>Switch model &amp; effort</Text>
              <Text> </Text>
              <Text color={accent}>← </Text>
              <Text color={semantic.textMuted}>Agents view</Text>
            </Text>
            <Text wrap="truncate">
              <Text color={accent}>/resume </Text>
              <Text color={semantic.textMuted}>Resume past session </Text>
              <Text> </Text>
              <Text color={accent}>? </Text>
              <Text color={semantic.textMuted}>All shortcuts</Text>
            </Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}
