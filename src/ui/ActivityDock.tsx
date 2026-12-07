import React from "react";
import { Box } from "ink";
import type { SessionState } from "../types/acp.js";
import { TaskChecklist } from "./TaskChecklist.js";

export interface ActivityDockProps {
  session: SessionState;
  /** Rows the dock may use; 0 hides it (the permission modal keeps its rows first). */
  maxRows: number;
  accentColor?: string;
}

/** Rows the dock wants for `session` (0 when it has nothing to show). */
export function activityDockRows(session: SessionState): number {
  const steps = session.taskSteps;
  return steps && steps.length > 0 ? steps.length + 1 : 0;
}

/**
 * Pinned above the prompt while a turn runs.
 * Task 13 adds the subagent strip below the checklist (see SLOT below).
 */
export function ActivityDock({
  session,
  maxRows,
  accentColor,
}: ActivityDockProps): React.JSX.Element | null {
  const steps = session.taskSteps;
  if (maxRows < 1 || !steps || steps.length === 0) return null;
  return (
    <Box flexDirection="column" flexShrink={0}>
      <TaskChecklist
        steps={steps}
        maxRows={maxRows}
        running
        {...(accentColor ? { accentColor } : {})}
      />
      {/* SLOT (Task 13): subagent strip renders here. */}
    </Box>
  );
}
