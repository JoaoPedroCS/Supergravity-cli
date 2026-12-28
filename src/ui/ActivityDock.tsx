import React from "react";
import { Box, Text } from "ink";
import type { SessionState, TaskStep, ToolCallRecord } from "../types/acp.js";
import { stepProgress } from "../store/task-steps.js";
import type { AnimationClock } from "./animation-clock.js";
import { noteRender } from "./app/render-observer.js";
import { TaskChecklist } from "./TaskChecklist.js";
import {
  pendingBackgroundTasks,
  runningSubagents,
  SubagentStrip,
  swarmSubagents,
  type LiveBuilderItem,
  type PendingBackgroundTaskItem,
} from "./SubagentStrip.js";

export type ActivityDockSession = Pick<SessionState, "sessionId" | "taskSteps" | "backgroundTasks"> & {
  readonly toolCalls?: readonly ToolCallRecord[];
  readonly activeTurn?: SessionState["activeTurn"];
};

export interface ActivityDockProps {
  session: ActivityDockSession;
  liveBuilders?: readonly LiveBuilderItem[];
  maxRows: number;
  accentColor?: string;
  clock?: AnimationClock;
}

function dockContent(
  session: ActivityDockSession,
  liveBuilders: readonly LiveBuilderItem[] = [],
): {
  stepCount: number;
  pending: PendingBackgroundTaskItem[];
  running: ToolCallRecord[];
  swarm: ToolCallRecord[];
  subagents: number;
  wanted: number;
} {
  const steps = session.taskSteps;
  const stepCount = steps ? steps.length : 0;
  const calls = session.toolCalls ?? session.activeTurn?.toolCalls ?? [];
  const pending = pendingBackgroundTasks(session.backgroundTasks, liveBuilders);
  const running = runningSubagents(calls);
  const swarm = swarmSubagents(calls);
  const subagents = liveBuilders.length + pending.length + running.length + (swarm.length > 0 ? 1 + swarm.length : 0);
  return {
    stepCount,
    pending,
    running,
    swarm,
    subagents,
    wanted: (stepCount > 0 ? stepCount + 1 : 0) + subagents,
  };
}

export function activityDockRows(session: ActivityDockSession, liveBuilders: readonly LiveBuilderItem[] = []): number {
  return dockContent(session, liveBuilders).wanted;
}

function formatDockSummary(
  taskSteps: TaskStep[] | null,
  running: readonly ToolCallRecord[],
  swarm: readonly ToolCallRecord[],
  liveBuilders: readonly LiveBuilderItem[] = [],
  pending: readonly PendingBackgroundTaskItem[] = [],
): string {
  const parts: string[] = [];
  if (taskSteps && taskSteps.length > 0) {
    const { done, total } = stepProgress(taskSteps);
    parts.push(`Tasks ${done}/${total}`);
  }
  const startingCount = pending.filter((t) => t.status === "running").length;
  const queuedCount = pending.length - startingCount;
  const builderCount = liveBuilders.length + startingCount;
  if (builderCount > 0) {
    parts.push(`${builderCount} ${builderCount === 1 ? "builder" : "builders"}`);
  }
  if (queuedCount > 0) {
    parts.push(`${queuedCount} queued`);
  }
  if (swarm.length > 0) {
    const done = swarm.filter((tc) => tc.status === "completed" || tc.status === "answered").length;
    parts.push(`swarm ${done}/${swarm.length}`);
  }
  if (running.length > 0) {
    parts.push(`${running.length} ${running.length === 1 ? "subagent" : "subagents"}`);
  }
  return parts.join(" · ");
}

export function dockSummary(session: SessionState, liveBuilders: readonly LiveBuilderItem[] = []): string {
  const calls = session.activeTurn?.toolCalls ?? [];
  return formatDockSummary(
    session.taskSteps,
    runningSubagents(calls),
    swarmSubagents(calls),
    liveBuilders,
    pendingBackgroundTasks(session.backgroundTasks, liveBuilders),
  );
}

export const ActivityDock = React.memo(function ActivityDock({
  session,
  liveBuilders = [],
  maxRows,
  accentColor,
  clock,
}: ActivityDockProps): React.JSX.Element | null {
  noteRender("activityDock");
  const { stepCount, pending, running, swarm, subagents, wanted } = dockContent(session, liveBuilders);
  if (maxRows < 1 || wanted === 0) return null;
  const fits = wanted <= maxRows;
  if (!fits && (maxRows <= 2 || (stepCount > 0 && subagents > 0 && maxRows < 3))) {
    return (
      <Box flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {formatDockSummary(session.taskSteps, running, swarm, liveBuilders, pending)}
        </Text>
      </Box>
    );
  }
  const stripRows =
    !fits && subagents > 0 ? Math.min(subagents, Math.max(1, maxRows - (stepCount > 0 ? 2 : 0))) : subagents;
  const checklistRows = fits ? stepCount + 1 : maxRows - stripRows;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {stepCount > 0 ? (
        <TaskChecklist
          steps={session.taskSteps ?? []}
          maxRows={checklistRows}
          running
          clock={clock}
          {...(accentColor ? { accentColor } : {})}
        />
      ) : null}
      <SubagentStrip
        running={running}
        swarm={swarm}
        liveBuilders={liveBuilders}
        pendingTasks={pending}
        maxRows={stripRows}
      />
    </Box>
  );
});
