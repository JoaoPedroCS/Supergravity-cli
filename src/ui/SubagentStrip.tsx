import React from "react";
import { Box, Text } from "ink";
import type { SessionStatus, ToolCallRecord } from "../types/acp.js";
import { useTheme, type SemanticPalette } from "./theme.js";

export interface LiveBuilderItem {
  sessionId: string;
  modelLabel: string;
  effort?: string;
  status: SessionStatus;
  active: boolean;
  cold: boolean;
  remainingSeconds: number;
}

export function formatRemainingTtl(remainingSeconds: number, cold = false): string {
  if (cold || remainingSeconds <= 0) return "cold";
  if (remainingSeconds >= 60) return `${Math.ceil(remainingSeconds / 60)}m left`;
  return `${Math.ceil(remainingSeconds)}s left`;
}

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

/** Total rows the SubagentStrip wants (live builders + running subagents + swarm header/rows). */
export function subagentStripRows(
  toolCalls: readonly ToolCallRecord[],
  liveBuilders: readonly LiveBuilderItem[] = [],
): number {
  const running = runningSubagents(toolCalls).length;
  const swarm = swarmSubagents(toolCalls).length;
  return liveBuilders.length + running + (swarm > 0 ? 1 + swarm : 0);
}

export interface SubagentStripProps {
  toolCalls?: readonly ToolCallRecord[];
  running?: readonly ToolCallRecord[];
  swarm?: readonly ToolCallRecord[];
  liveBuilders?: readonly LiveBuilderItem[];
  maxRows: number;
}

function renderLiveBuilder(
  builder: LiveBuilderItem,
  semantic: SemanticPalette,
): React.JSX.Element {
  const effortPart = builder.effort ? `(${builder.effort})` : "";
  if (builder.status === "waiting_approval") {
    return (
      <Text key={builder.sessionId} color={semantic.statusWarning} wrap="truncate-end">
        {`▲ Builder · ${builder.modelLabel}${effortPart} · waiting approval`}
      </Text>
    );
  }
  if (builder.active || builder.status === "thinking" || builder.status === "working") {
    return (
      <Text key={builder.sessionId} color={semantic.toolSubagent} wrap="truncate-end">
        {`◇ Builder · ${builder.modelLabel}${effortPart} · working`}
      </Text>
    );
  }
  const ttlLabel = formatRemainingTtl(builder.remainingSeconds, builder.cold);
  const isCold = builder.cold || builder.remainingSeconds <= 0;
  return (
    <Text
      key={builder.sessionId}
      color={isCold ? undefined : semantic.statusSuccess}
      dimColor={isCold}
      wrap="truncate-end"
    >
      {`● Builder · ${builder.modelLabel}${effortPart} · ${ttlLabel}`}
    </Text>
  );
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

/** Live builders + swarm checklist section + running subagent rows; hidden when empty. */
export const SubagentStrip = React.memo(function SubagentStrip({
  toolCalls,
  running: runningProp,
  swarm: swarmProp,
  liveBuilders = [],
  maxRows,
}: SubagentStripProps): React.JSX.Element | null {
  const { semantic } = useTheme();
  const running = runningProp ?? runningSubagents(toolCalls ?? []);
  const swarm = swarmProp ?? swarmSubagents(toolCalls ?? []);
  const otherWanted = running.length + (swarm.length > 0 ? 1 + swarm.length : 0);
  const totalWanted = liveBuilders.length + otherWanted;
  if (totalWanted === 0 || maxRows < 1) return null;

  const buildersBudget =
    liveBuilders.length > 0
      ? otherWanted > 0
        ? Math.max(1, maxRows - Math.min(otherWanted, Math.max(1, maxRows - 1)))
        : maxRows
      : 0;
  const buildersOverflow = liveBuilders.length > buildersBudget;
  const shownBuilders = buildersOverflow
    ? liveBuilders.slice(0, Math.max(0, buildersBudget - 1))
    : liveBuilders.slice(0, buildersBudget);
  const buildersUsed =
    shownBuilders.length + (buildersOverflow && buildersBudget > 0 ? 1 : 0);

  const remainingRows = Math.max(0, maxRows - buildersUsed);
  const swarmBudget =
    swarm.length > 0 && remainingRows > 0
      ? running.length > 0
        ? Math.max(1, remainingRows - Math.min(running.length, Math.max(1, remainingRows - 1)))
        : remainingRows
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
    swarm.length > 0 && swarmBudget > 0
      ? 1 + shownSwarm.length + (swarmOverflow && swarmBudget > 1 ? 1 : 0)
      : 0;
  const swarmDone = swarm.filter(
    (tc) => tc.status === "completed" || tc.status === "answered",
  ).length;

  const runningBudget = Math.max(0, remainingRows - swarmUsed);
  const runningOverflow = running.length > runningBudget;
  const shownRunning = runningOverflow
    ? running.slice(0, Math.max(0, runningBudget - 1))
    : running.slice(0, runningBudget);

  return (
    <Box flexDirection="column" flexShrink={0}>
      {shownBuilders.map((builder) => renderLiveBuilder(builder, semantic))}
      {buildersOverflow && buildersBudget > 0 ? (
        <Text dimColor wrap="truncate-end">
          {`+${liveBuilders.length - shownBuilders.length} more builders`}
        </Text>
      ) : null}
      {swarm.length > 0 && swarmBudget > 0 ? (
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
