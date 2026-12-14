import React from "react";
import { Box, Text } from "ink";
import type { BackgroundTaskSummary, SessionStatus, ToolCallRecord } from "../types/acp.js";
import { sanitizeBackgroundText } from "./app/use-background-task-notices.js";
import { useTheme, type SemanticPalette } from "./theme.js";

export interface LiveBuilderItem {
  sessionId: string;
  modelLabel: string;
  effort?: string;
  status: SessionStatus;
  active: boolean;
  cold: boolean;
  remainingSeconds: number;
  /** Sanitized short preview of the active background task assigned to this Builder. */
  taskPreview?: string;
}

export interface PendingBackgroundTaskItem {
  taskId: string;
  status: "queued" | "running";
  taskPreview: string;
}

/** Active background tasks not already represented by a `LiveBuilderItem` (queued or starting). */
export function pendingBackgroundTasks(
  backgroundTasks: readonly BackgroundTaskSummary[] | undefined,
  liveBuilders: readonly LiveBuilderItem[] = [],
): PendingBackgroundTaskItem[] {
  if (!backgroundTasks || backgroundTasks.length === 0) return [];
  const liveIds = new Set(liveBuilders.map((b) => b.sessionId));
  const out: PendingBackgroundTaskItem[] = [];
  for (const task of backgroundTasks) {
    if (task.status !== "queued" && task.status !== "running") continue;
    if (task.status === "running" && task.childSessionId && liveIds.has(task.childSessionId)) continue;
    out.push({
      taskId: task.taskId,
      status: task.status,
      taskPreview: sanitizeBackgroundText(task.taskPreview, 80),
    });
  }
  return out;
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
      tc.subagent !== undefined && tc.name !== "swarm" && (tc.status === "pending" || tc.status === "in_progress"),
  );
}

/** Swarm agent calls (all statuses kept visible while the turn is active). */
export function swarmSubagents(toolCalls: readonly ToolCallRecord[]): ToolCallRecord[] {
  return toolCalls.filter((tc) => tc.subagent !== undefined && tc.name === "swarm");
}

/** Total rows the SubagentStrip wants (live builders + pending background tasks + running subagents + swarm header/rows). */
export function subagentStripRows(
  toolCalls: readonly ToolCallRecord[],
  liveBuilders: readonly LiveBuilderItem[] = [],
  pendingTasks: readonly PendingBackgroundTaskItem[] = [],
): number {
  const running = runningSubagents(toolCalls).length;
  const swarm = swarmSubagents(toolCalls).length;
  return liveBuilders.length + pendingTasks.length + running + (swarm > 0 ? 1 + swarm : 0);
}

export interface SubagentStripProps {
  toolCalls?: readonly ToolCallRecord[];
  running?: readonly ToolCallRecord[];
  swarm?: readonly ToolCallRecord[];
  liveBuilders?: readonly LiveBuilderItem[];
  pendingTasks?: readonly PendingBackgroundTaskItem[];
  maxRows: number;
}

function renderLiveBuilder(builder: LiveBuilderItem, semantic: SemanticPalette): React.JSX.Element {
  const effortPart = builder.effort ? `(${builder.effort})` : "";
  const preview = sanitizeBackgroundText(builder.taskPreview, 80);
  const previewPart = preview ? ` · ${preview}` : "";
  if (builder.status === "waiting_approval") {
    return (
      <Text key={builder.sessionId} color={semantic.statusWarning} wrap="truncate-end">
        {`▲ Builder · ${builder.modelLabel}${effortPart} · waiting approval${previewPart}`}
      </Text>
    );
  }
  if (builder.active || builder.status === "thinking" || builder.status === "working") {
    return (
      <Text key={builder.sessionId} color={semantic.toolSubagent} wrap="truncate-end">
        {`◇ Builder · ${builder.modelLabel}${effortPart} · working${previewPart}`}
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

function renderPendingBackgroundTask(task: PendingBackgroundTaskItem, semantic: SemanticPalette): React.JSX.Element {
  const preview = sanitizeBackgroundText(task.taskPreview, 80);
  const previewPart = preview ? ` · ${preview}` : "";
  if (task.status === "queued") {
    return (
      <Text key={task.taskId} color={semantic.textMuted} dimColor={!semantic.textMuted} wrap="truncate-end">
        {`◷ Builder · queued${previewPart}`}
      </Text>
    );
  }
  return (
    <Text key={task.taskId} color={semantic.toolSubagent} wrap="truncate-end">
      {`◇ Builder · starting${previewPart}`}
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

/** Live builders + pending background tasks + swarm checklist section + running subagent rows; hidden when empty. */
export const SubagentStrip = React.memo(function SubagentStrip({
  toolCalls,
  running: runningProp,
  swarm: swarmProp,
  liveBuilders = [],
  pendingTasks = [],
  maxRows,
}: SubagentStripProps): React.JSX.Element | null {
  const { semantic } = useTheme();
  const running = runningProp ?? runningSubagents(toolCalls ?? []);
  const swarm = swarmProp ?? swarmSubagents(toolCalls ?? []);
  const builderTotal = liveBuilders.length + pendingTasks.length;
  const otherWanted = running.length + (swarm.length > 0 ? 1 + swarm.length : 0);
  const totalWanted = builderTotal + otherWanted;
  if (totalWanted === 0 || maxRows < 1) return null;

  const buildersBudget =
    builderTotal > 0
      ? otherWanted > 0
        ? Math.max(1, maxRows - Math.min(otherWanted, Math.max(1, maxRows - 1)))
        : maxRows
      : 0;
  const buildersOverflow = builderTotal > buildersBudget;
  const builderSlots = buildersOverflow ? Math.max(0, buildersBudget - 1) : buildersBudget;
  const shownBuilders = liveBuilders.slice(0, builderSlots);
  const shownPending = pendingTasks.slice(0, Math.max(0, builderSlots - shownBuilders.length));
  const buildersUsed = shownBuilders.length + shownPending.length + (buildersOverflow && buildersBudget > 0 ? 1 : 0);

  const remainingRows = Math.max(0, maxRows - buildersUsed);
  const swarmBudget =
    swarm.length > 0 && remainingRows > 0
      ? running.length > 0
        ? Math.max(1, remainingRows - Math.min(running.length, Math.max(1, remainingRows - 1)))
        : remainingRows
      : 0;
  const swarmAvail = Math.max(0, swarmBudget - 1);
  const swarmOverflow = swarm.length > swarmAvail;
  const shownSwarm = swarmBudget <= 1 ? [] : swarmOverflow ? swarm.slice(0, Math.max(0, swarmAvail - 1)) : swarm;
  const swarmUsed =
    swarm.length > 0 && swarmBudget > 0 ? 1 + shownSwarm.length + (swarmOverflow && swarmBudget > 1 ? 1 : 0) : 0;
  const swarmDone = swarm.filter((tc) => tc.status === "completed" || tc.status === "answered").length;

  const runningBudget = Math.max(0, remainingRows - swarmUsed);
  const runningOverflow = running.length > runningBudget;
  const shownRunning = runningOverflow
    ? running.slice(0, Math.max(0, runningBudget - 1))
    : running.slice(0, runningBudget);

  return (
    <Box flexDirection="column" flexShrink={0}>
      {shownBuilders.map((builder) => renderLiveBuilder(builder, semantic))}
      {shownPending.map((task) => renderPendingBackgroundTask(task, semantic))}
      {buildersOverflow && buildersBudget > 0 ? (
        <Text dimColor wrap="truncate-end">
          {`+${builderTotal - shownBuilders.length - shownPending.length} more builders`}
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
