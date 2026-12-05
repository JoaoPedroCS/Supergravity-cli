import React from "react";
import { Box, Text } from "ink";
import { Mascot } from "../mascot/Mascot.js";
import { mapStatusToMascot } from "../store/session-store.js";
import type { SessionState, SessionStatus } from "../types/acp.js";

export interface HeaderProps {
  session: SessionState;
  /** Show the 34×10 head crop of the mascot (hidden on the welcome screen and narrow terminals). */
  showMascot?: boolean;
}

const STATUS_META: Record<SessionStatus, { label: string; color: string }> = {
  idle: { label: "Idle", color: "gray" },
  thinking: { label: "Thinking...", color: "cyan" },
  working: { label: "Working...", color: "blue" },
  waiting_approval: { label: "Needs Approval", color: "yellow" },
  waiting_input: { label: "Needs Input", color: "magenta" },
  done: { label: "Done", color: "green" },
  interrupted: { label: "Interrupted", color: "yellow" },
  error: { label: "Error", color: "red" },
};

/**
 * Render the top header with the genie's head crop and active session metadata.
 */
export function Header({ session, showMascot = true }: HeaderProps): React.JSX.Element {
  const modelName =
    session.availableModels.find((m) => m.modelId === session.modelId)?.name ??
    (session.modelId || "default");
  const modeName =
    session.availableModes.find((m) => m.id === session.modeId)?.name ??
    (session.modeId || "default");
  const thoughtName =
    session.availableThoughtLevels.find((t) => t.value === session.thoughtLevel)
      ?.name ?? (session.thoughtLevel || "default");

  const statusMeta = STATUS_META[session.status];

  return (
    <Box
      flexDirection="row"
      flexShrink={0}
      borderStyle="round"
      borderColor="gray"
      paddingX={1}
      gap={2}
    >
      {showMascot ? <Mascot state={mapStatusToMascot(session.status)} variant="head" /> : null}
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        <Box
          flexDirection="row"
          justifyContent="space-between"
          gap={1}
          flexShrink={0}
        >
          <Box flexShrink={1}>
            <Text wrap="truncate">
              <Text bold color="cyan">
                Anti-Friction
              </Text>
              {session.title ? <Text dimColor> · {session.title}</Text> : null}
            </Text>
          </Box>
          <Box flexShrink={0}>
            <Text color={statusMeta.color} bold>
              {statusMeta.label}
            </Text>
          </Box>
        </Box>

        <Text wrap="truncate">
          <Text dimColor>Model: </Text>
          <Text>{modelName}</Text>
        </Text>

        <Text wrap="truncate">
          <Text dimColor>Mode: </Text>
          <Text>{modeName}</Text>
          <Text dimColor>  |  Thinking: </Text>
          <Text>{thoughtName}</Text>
        </Text>

        <Text wrap="truncate-middle">
          <Text dimColor>CWD: </Text>
          <Text>{session.cwd}</Text>
        </Text>

        {session.errorMessage ? (
          <Text color="red" wrap="truncate">
            {session.errorMessage}
          </Text>
        ) : null}

        <Text dimColor wrap="truncate">
          ← Sessions  /model  /mode  /thought  PgUp/PgDn Scroll  Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
