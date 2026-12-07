import React from "react";
import { Box, Text } from "ink";
import type { ToolCallRecord } from "../types/acp.js";
import { useTheme } from "./theme.js";

/** Subagent calls still running (pending or in progress). */
export function runningSubagents(toolCalls: readonly ToolCallRecord[]): ToolCallRecord[] {
  return toolCalls.filter(
    (tc) => tc.subagent !== undefined && (tc.status === "pending" || tc.status === "in_progress"),
  );
}

export interface SubagentStripProps {
  toolCalls: readonly ToolCallRecord[];
  maxRows: number;
}

/** One `◇ <role> · working` line per running subagent; hidden when none. */
export function SubagentStrip({
  toolCalls,
  maxRows,
}: SubagentStripProps): React.JSX.Element | null {
  const { accent } = useTheme();
  const running = runningSubagents(toolCalls);
  if (running.length === 0 || maxRows < 1) return null;
  const overflow = running.length > maxRows;
  const shown = overflow ? running.slice(0, Math.max(0, maxRows - 1)) : running;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {shown.map((tc) => (
        <Text key={tc.toolCallId} color={accent} wrap="truncate-end">
          {`◇ ${tc.subagent?.role ?? tc.name} · working`}
        </Text>
      ))}
      {overflow ? <Text dimColor>{`+${running.length - shown.length} more subagents`}</Text> : null}
    </Box>
  );
}
