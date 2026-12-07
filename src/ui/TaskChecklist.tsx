import React from "react";
import { Box, Text } from "ink";
import type { TaskStep } from "../types/acp.js";
import { stepProgress } from "../store/task-steps.js";
import { fitLayout } from "./fit-layout.js";
import { useTheme } from "./theme.js";

export interface TaskChecklistProps {
  steps: TaskStep[];
  /** Total rows available, header and overflow marker included. */
  maxRows: number;
  /** Turn still running: header reads `n/m steps · Working...`. */
  running?: boolean;
  accentColor?: string;
}

/** Visible slice `[start, end)` of the steps; the rest collapse into markers. */
export function checklistWindow(
  steps: TaskStep[],
  maxRows: number,
): { start: number; end: number } {
  const n = steps.length;
  if (n + 1 <= maxRows) return { start: 0, end: n };
  let active = steps.findIndex((s) => s.status === "in_progress");
  if (active < 0) active = steps.findIndex((s) => s.status === "pending");
  if (active < 0) active = n - 1;
  // Degenerate: only header + the active row fit (no markers).
  if (maxRows <= 2) return maxRows === 2 ? { start: active, end: active + 1 } : { start: 0, end: 0 };
  // Collapse the earliest steps first (one marker).
  const hidden = n - (maxRows - 2);
  if (hidden >= 1 && hidden <= active) return { start: hidden, end: n };
  // Otherwise collapse trailing steps too, keeping the active step visible.
  if (active === 0) return { start: 0, end: maxRows - 2 };
  // Three rows: header + earlier marker + the active row.
  if (maxRows === 3) return { start: active, end: active + 1 };
  const visible = Math.max(1, maxRows - 3);
  return { start: active, end: Math.min(n, active + visible) };
}

export function TaskChecklist({
  steps,
  maxRows,
  running = false,
  accentColor,
}: TaskChecklistProps): React.JSX.Element | null {
  const { accent } = useTheme();
  if (steps.length === 0 || maxRows < 1) return null;
  const { done, total } = stepProgress(steps);
  const { start: hidden, end } = checklistWindow(steps, maxRows);
  const visible = steps.slice(hidden, end);
  const later = steps.length - end;
  const omitted = hidden + later;
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text dimColor>
        {`${done}/${total} steps`}
        {running ? " · Working..." : ""}
        {maxRows === 2 && omitted > 0 ? ` · +${omitted} hidden` : ""}
      </Text>
      {hidden > 0 && maxRows >= 3 ? (
        <Text dimColor>
          {maxRows === 3 && later > 0
            ? `⋮ ${hidden} earlier · ${later} more`
            : `⋮ ${hidden} earlier`}
        </Text>
      ) : null}
      {visible.map((step, i) =>
        step.status === "done" ? (
          <Text key={`${hidden + i}`} color="green">{`✓ ${step.title}`}</Text>
        ) : step.status === "in_progress" ? (
          <Text key={`${hidden + i}`} bold color={accentColor ?? accent}>
            {`● ${step.title}`}
          </Text>
        ) : (
          <Text key={`${hidden + i}`} dimColor>{`○ ${step.title}`}</Text>
        ),
      )}
      {later > 0 && (maxRows >= 4 || (maxRows === 3 && hidden === 0)) ? (
        <Text dimColor>{`⋮ ${later} more`}</Text>
      ) : null}
    </Box>
  );
}
