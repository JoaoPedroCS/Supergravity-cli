import React from "react";
import { Box, Text } from "ink";
import type { ToolCallRecord } from "../types/acp.js";
import { useTheme, type SemanticPalette } from "./theme.js";

/** Non-swarm subagent calls still running (pending or in progress). */
export function runningSubagents(toolCalls: readonly ToolCallRecord[]): ToolCallRecord[] {
  return toolCalls.filter(
    (tc) =>
      tc.subagent !== undefined &&
      tc.name !== "swarm" &&
      (tc.status === "pending" || tc.status === "in_progress"),
  );
}

/** Swarm agent calls (all statuses kept visible while the turn is active). */
export function swarmSubagents(toolCalls: readonly ToolCallRecord[]): ToolCallRecord[] {
  return toolCalls.filter((tc) => tc.subagent !== undefined && tc.name === "swarm");
}

/** Total rows the SubagentStrip wants (running subagents + swarm header/rows). */
export function subagentStripRows(toolCalls: readonly ToolCallRecord[]): number {
  const running = runningSubagents(toolCalls).length;
  const swarm = swarmSubagents(toolCalls).length;
  return running + (swarm > 0 ? 1 + swarm : 0);
}

export interface SubagentStripProps {
  toolCalls?: readonly ToolCallRecord[];
  running?: readonly ToolCallRecord[];
  swarm?: readonly ToolCallRecord[];
  maxRows: number;
}

function renderSwarmAgent(tc: ToolCallRecord, semantic: SemanticPalette): React.JSX.Element {
  const role = tc.subagent?.role ?? tc.name;
  if (tc.status === "completed" || tc.status === "answered") {
    return (
      <Text key={tc.toolCallId} color={semantic.statusSuccess} wrap="truncate-end">
        {`✓ ${role} · done`}
      </Text>
    );
  }
  if (tc.status === "failed") {
    return (
      <Text key={tc.toolCallId} color={semantic.statusError} wrap="truncate-end">
        {`✗ ${role} · failed`}
      </Text>
    );
  }
  return (
    <Text key={tc.toolCallId} color={semantic.toolSubagent} wrap="truncate-end">
      {`◇ ${role} · working`}
    </Text>
  );
}

/** Swarm checklist section + running subagent rows; hidden when empty. */
export const SubagentStrip = React.memo(function SubagentStrip({
  toolCalls,
  running: runningProp,
  swarm: swarmProp,
  maxRows,
}: SubagentStripProps): React.JSX.Element | null {
  const { semantic } = useTheme();
  const running = runningProp ?? runningSubagents(toolCalls ?? []);
  const swarm = swarmProp ?? swarmSubagents(toolCalls ?? []);
  const totalWanted = running.length + (swarm.length > 0 ? 1 + swarm.length : 0);
  if (totalWanted === 0 || maxRows < 1) return null;

  const swarmBudget =
    swarm.length > 0
      ? running.length > 0
        ? Math.max(1, maxRows - Math.min(running.length, Math.max(1, maxRows - 1)))
        : maxRows
      : 0;
  const swarmAvail = Math.max(0, swarmBudget - 1);
  const swarmOverflow = swarm.length > swarmAvail;
  const shownSwarm =
    swarmBudget <= 1
      ? []
      : swarmOverflow
        ? swarm.slice(0, Math.max(0, swarmAvail - 1))
        : swarm;
  const swarmUsed =
    swarm.length > 0
      ? 1 + shownSwarm.length + (swarmOverflow && swarmBudget > 1 ? 1 : 0)
      : 0;
  const swarmDone = swarm.filter(
    (tc) => tc.status === "completed" || tc.status === "answered",
  ).length;

  const runningBudget = Math.max(0, maxRows - swarmUsed);
  const runningOverflow = running.length > runningBudget;
  const shownRunning = runningOverflow
    ? running.slice(0, Math.max(0, runningBudget - 1))
    : running.slice(0, runningBudget);

  return (
    <Box flexDirection="column" flexShrink={0}>
      {swarm.length > 0 ? (
        <>
          <Text dimColor wrap="truncate-end">
            {`swarm ${swarmDone}/${swarm.length} done`}
          </Text>
          {shownSwarm.map((tc) => renderSwarmAgent(tc, semantic))}
          {swarmOverflow && swarmBudget > 1 ? (
            <Text dimColor wrap="truncate-end">
              {`+${swarm.length - shownSwarm.length} more agents`}
            </Text>
          ) : null}
        </>
      ) : null}
      {shownRunning.map((tc) => (
        <Text key={tc.toolCallId} color={semantic.toolSubagent} wrap="truncate-end">
          {`◇ ${tc.subagent?.role ?? tc.name} · working`}
        </Text>
      ))}
      {runningOverflow && runningBudget > 0 ? (
        <Text dimColor wrap="truncate-end">
          {`+${running.length - shownRunning.length} more subagents`}
        </Text>
      ) : null}
    </Box>
  );
});
