import React from "react";
import { Box, Text } from "ink";
import type { TaskStep } from "../types/acp.js";
import { stepProgress } from "../store/task-steps.js";
import { sharedAnimationClock, useAnimationTick, type AnimationClock } from "./animation-clock.js";
import { THINKING_GLYPHS } from "./ThinkingIndicator.js";
import { resolveSemanticPalette, useTheme, type ColorMode, type SemanticPalette } from "./theme.js";
import { resolveSessionColorInk, resolveValidSessionColor } from "./session-colors.js";

export interface TaskChecklistProps {
  steps: TaskStep[];
  /** Total rows available, header and overflow marker included. */
  maxRows: number;
  /** Turn still running: header reads `n/m steps · Working...`. */
  running?: boolean;
  accentColor?: string;
  clock?: AnimationClock;
}

/** Visible slice `[start, end)` of the steps; the rest collapse into markers. */
export function checklistWindow(steps: TaskStep[], maxRows: number): { start: number; end: number } {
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

export interface TaskStepStyle {
  glyph?: string;
  glyphColor: string | undefined;
  glyphDim: boolean;
  titleColor: string | undefined;
  titleDim: boolean;
  titleBold: boolean;
}

const STEP_STATUS_GLYPHS: Record<Exclude<TaskStep["status"], "in_progress">, string> = {
  done: "✓",
  failed: "✗",
  skipped: "–",
  cancelled: "⊘",
  pending: "○",
};
/** Shown for an in-progress step once its turn has ended and the list is frozen. */
const FROZEN_STEP_GLYPH = "◌";

/** One line for a finished checklist: `Tasks 2/3 · 1 failed`. */
export function formatChecklistSummary(steps: TaskStep[]): string {
  const { done, total } = stepProgress(steps);
  const failed = steps.filter((step) => step.status === "failed").length;
  return `Tasks ${done}/${total}${failed > 0 ? ` · ${failed} failed` : ""}`;
}

/** Resolve step glyph/title colors so completed steps stay subtle while active steps stand out. */
export function resolveTaskStepStyle(
  status: TaskStep["status"],
  accentOverride: string | undefined,
  colorMode: ColorMode = "truecolor",
  palette?: SemanticPalette,
): TaskStepStyle {
  const semantic = palette ?? resolveSemanticPalette(colorMode);
  const noColor = colorMode === "none";
  switch (status) {
    case "done":
      return {
        glyph: STEP_STATUS_GLYPHS.done,
        glyphColor: semantic.statusSuccess,
        glyphDim: true,
        titleColor: undefined,
        titleDim: true,
        titleBold: false,
      };
    case "in_progress": {
      const activeColor = noColor ? undefined : (accentOverride ?? semantic.statusWorking);
      return {
        glyphColor: activeColor,
        glyphDim: false,
        titleColor: activeColor,
        titleDim: false,
        titleBold: true,
      };
    }
    case "failed":
      return {
        glyph: STEP_STATUS_GLYPHS.failed,
        glyphColor: semantic.statusError,
        glyphDim: false,
        titleColor: semantic.statusError,
        titleDim: false,
        titleBold: false,
      };
    case "skipped":
    case "cancelled":
    case "pending":
      return {
        glyph: STEP_STATUS_GLYPHS[status],
        glyphColor: undefined,
        glyphDim: true,
        titleColor: undefined,
        titleDim: true,
        titleBold: false,
      };
  }
}

function renderStep(
  step: TaskStep,
  key: string,
  activeColor: string | undefined,
  activeGlyph: string,
  colorMode: ColorMode,
  semantic: SemanticPalette,
): React.JSX.Element {
  const style = resolveTaskStepStyle(step.status, activeColor, colorMode, semantic);
  const glyph = step.status === "in_progress" ? activeGlyph : style.glyph!;
  if (style.glyphColor === style.titleColor && style.glyphDim === style.titleDim) {
    return (
      <Text key={key} bold={style.titleBold} color={style.titleColor} dimColor={style.titleDim} wrap="truncate-end">
        {`${glyph} ${step.title}`}
      </Text>
    );
  }
  return (
    <Text key={key} wrap="truncate-end">
      <Text color={style.glyphColor} dimColor={style.glyphDim} bold={style.titleBold}>
        {glyph}
      </Text>{" "}
      <Text color={style.titleColor} dimColor={style.titleDim} bold={style.titleBold}>
        {step.title}
      </Text>
    </Text>
  );
}

const LEFT_RAIL_BORDER = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▎",
} as const;

const PROGRESS_BAR_WIDTH = 8;

function renderMicroProgressBar(
  done: number,
  total: number,
  fillColor: string | undefined,
  trackColor: string | undefined,
): React.JSX.Element {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const filled = Math.round(ratio * PROGRESS_BAR_WIDTH);
  const empty = PROGRESS_BAR_WIDTH - filled;
  const fullPart = "━".repeat(filled);
  const emptyPart = empty > 0 ? `${filled > 0 ? "╺" : "━"}${"━".repeat(empty - 1)}` : "";
  return (
    <>
      {fullPart ? <Text color={fillColor}>{fullPart}</Text> : null}
      {emptyPart ? (
        <Text color={trackColor} dimColor={!trackColor}>
          {emptyPart}
        </Text>
      ) : null}
    </>
  );
}

export function TaskChecklist({
  steps,
  maxRows,
  running = false,
  accentColor,
  clock = sharedAnimationClock,
}: TaskChecklistProps): React.JSX.Element | null {
  const { accent, colorMode, background, semantic } = useTheme();
  const visibleChecklist = steps.length > 0 && maxRows >= 1;
  const hasInProgress = visibleChecklist && maxRows >= 2 && steps.some((s) => s.status === "in_progress");
  const clockEnabled = clock.isEnabled();
  const tick = useAnimationTick(Boolean(running && hasInProgress), clock);
  if (!visibleChecklist) return null;

  const resolvedAccentOverride =
    resolveValidSessionColor(accentColor) !== undefined
      ? resolveSessionColorInk(accentColor, colorMode, background)
      : accentColor;
  const railColor = resolvedAccentOverride ?? accent ?? (running ? semantic.statusWorking : semantic.borderSubtle);
  const headerColor = resolvedAccentOverride ?? accent ?? (running ? semantic.statusWorking : undefined);
  const activeGlyph = !running
    ? FROZEN_STEP_GLYPH
    : clockEnabled
      ? THINKING_GLYPHS[tick % THINKING_GLYPHS.length]!
      : "⠋";
  const { done, total } = stepProgress(steps);
  const { start: hidden, end } = checklistWindow(steps, maxRows);
  const visible = steps.slice(hidden, end);
  const later = steps.length - end;
  const omitted = hidden + later;
  return (
    <Box
      flexDirection="column"
      flexShrink={0}
      borderStyle={LEFT_RAIL_BORDER}
      borderLeft={true}
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderLeftColor={railColor}
      paddingLeft={1}
    >
      <Text wrap="truncate-end">
        <Text bold color={headerColor}>
          Tasks
        </Text>
        {"  "}
        {renderMicroProgressBar(done, total, headerColor, semantic.borderSubtle)}
        {"  "}
        <Text bold color={headerColor}>
          {`${done}/${total} steps`}
        </Text>
        <Text color={semantic.textMuted} dimColor={!semantic.textMuted}>
          {running ? " · Working" : ""}
          {maxRows === 2 && omitted > 0 ? ` · +${omitted} hidden` : ""}
        </Text>
      </Text>
      {hidden > 0 && maxRows >= 3 ? (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint} wrap="truncate-end">
          {maxRows === 3 && later > 0 ? `⋮ ${hidden} earlier · ${later} more` : `⋮ ${hidden} earlier`}
        </Text>
      ) : null}
      {visible.map((step, i) =>
        renderStep(step, `${hidden + i}`, resolvedAccentOverride ?? accent, activeGlyph, colorMode, semantic),
      )}
      {later > 0 && (maxRows >= 4 || (maxRows === 3 && hidden === 0)) ? (
        <Text color={semantic.textFaint} dimColor={!semantic.textFaint} wrap="truncate-end">
          {`⋮ ${later} more`}
        </Text>
      ) : null}
    </Box>
  );
}
