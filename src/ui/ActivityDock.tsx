import React from "react";
import { Box, Text } from "ink";
import type { SessionState } from "../types/acp.js";
import { stepProgress } from "../store/task-steps.js";
import type { AnimationClock } from "./animation-clock.js";
import { TaskChecklist } from "./TaskChecklist.js";
import {
  runningSubagents,
  SubagentStrip,
  subagentStripRows,
  swarmSubagents,
} from "./SubagentStrip.js";

export interface ActivityDockProps {
  session: SessionState;
  /** Rows the dock may use; 0 hides it (the permission modal keeps its rows first). */
  maxRows: number;
  accentColor?: string;
  clock?: AnimationClock;
}

function dockContent(session: SessionState): { stepCount: number; subagents: number } {
  const steps = session.taskSteps;
  return {
    stepCount: steps ? steps.length : 0,
    subagents: subagentStripRows(session.activeTurn?.toolCalls ?? []),
  };
}

/** Rows the dock wants for `session` (0 when it has nothing to show). */
export function activityDockRows(session: SessionState): number {
  const { stepCount, subagents } = dockContent(session);
  return (stepCount > 0 ? stepCount + 1 : 0) + subagents;
}

/** `3/8 steps · 2 subagents`, the one-line form when rows are short. */
export function dockSummary(session: SessionState): string {
  const calls = session.activeTurn?.toolCalls ?? [];
  const running = runningSubagents(calls).length;
  const swarm = swarmSubagents(calls);
  const parts: string[] = [];
  if (session.taskSteps && session.taskSteps.length > 0) {
    const { done, total } = stepProgress(session.taskSteps);
    parts.push(`${done}/${total} steps`);
  }
  if (swarm.length > 0) {
    const done = swarm.filter(
      (tc) => tc.status === "completed" || tc.status === "answered",
    ).length;
    parts.push(`swarm ${done}/${swarm.length}`);
  }
  if (running > 0) parts.push(`${running} ${running === 1 ? "subagent" : "subagents"}`);
  return parts.join(" · ");
}

/** Pinned above the prompt while a turn runs: checklist, then the subagent strip. */
export function ActivityDock({
  session,
  maxRows,
  accentColor,
  clock,
}: ActivityDockProps): React.JSX.Element | null {
  const { stepCount, subagents } = dockContent(session);
  const wanted = activityDockRows(session);
  if (maxRows < 1 || wanted === 0) return null;
  const fits = wanted <= maxRows;
  // Collapse to one summary line only when almost no rows are left.
  if (!fits && (maxRows <= 2 || (stepCount > 0 && subagents > 0 && maxRows < 3))) {
    return (
      <Box flexShrink={0}>
        <Text dimColor wrap="truncate-end">
          {dockSummary(session)}
        </Text>
      </Box>
    );
  }
  const stripRows =
    !fits && subagents > 0
      ? Math.min(subagents, Math.max(1, maxRows - (stepCount > 0 ? 2 : 0)))
      : subagents;
  const checklistRows = fits
    ? stepCount + 1
    : maxRows - stripRows;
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
      <SubagentStrip toolCalls={session.activeTurn?.toolCalls ?? []} maxRows={stripRows} />
    </Box>
  );
}
