import React from "react";
import { Box, Text } from "ink";
import type { TaskStep } from "../types/acp.js";
import { stepProgress } from "../store/task-steps.js";
import { fitLayout } from "./fit-layout.js";

export interface TaskChecklistProps {
  steps: TaskStep[];
  /** Total rows available, header and overflow marker included. */
  maxRows: number;
  /** Turn still running: header reads `n/m steps · Working...`. */
  running?: boolean;
  accentColor?: string;
}

interface Window {
  hidden: number;
}

/** Rows used by a window: header, marker (when something is hidden) and visible steps. */
function windowRows(steps: TaskStep[], w: Window): number {
  return 1 + (w.hidden > 0 ? 1 : 0) + (steps.length - w.hidden);
}

/**
 * Collapse the earliest steps first, never past the first in-progress step.
 * With a marker the visible steps are `maxRows - 2`, otherwise `maxRows - 1`.
 */
export function checklistWindow(steps: TaskStep[], maxRows: number): number {
  const active = steps.findIndex((s) => s.status === "in_progress");
  const maxHidden = active >= 0 ? active : steps.length;
  const candidates: Window[] = [{ hidden: 0 }];
  for (let hidden = 1; hidden <= maxHidden; hidden += 1) candidates.push({ hidden });
  return fitLayout(candidates, (w) => windowRows(steps, w), maxRows).hidden;
}

export function TaskChecklist({
  steps,
  maxRows,
  running = false,
  accentColor,
}: TaskChecklistProps): React.JSX.Element | null {
  if (steps.length === 0 || maxRows < 1) return null;
  const { done, total } = stepProgress(steps);
  const hidden = checklistWindow(steps, maxRows);
  const visible = steps.slice(hidden);
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text dimColor>
        {`${done}/${total} steps`}
        {running ? " · Working..." : ""}
      </Text>
      {hidden > 0 ? <Text dimColor>{`⋮ ${hidden} earlier`}</Text> : null}
      {visible.map((step, i) =>
        step.status === "done" ? (
          <Text key={`${hidden + i}`} color="green">{`✓ ${step.title}`}</Text>
        ) : step.status === "in_progress" ? (
          <Text key={`${hidden + i}`} bold {...(accentColor ? { color: accentColor } : { color: "cyan" })}>
            {`● ${step.title}`}
          </Text>
        ) : (
          <Text key={`${hidden + i}`} dimColor>{`○ ${step.title}`}</Text>
        ),
      )}
    </Box>
  );
}
