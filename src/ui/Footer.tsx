import React from "react";
import { Box, Text } from "ink";
import { useShowHints } from "./hint-preference.js";
import type { QuotaViewState } from "../acp/quota.js";
import type { AvailableMode, ContextUsage } from "../types/acp.js";
import {
  computeAutoCompactPercent,
  resolveAutoCompactWindow,
  type ParsedAutoCompactOverride,
} from "../store/auto-compact.js";
import { formatStatusLineQuota } from "./quota-format.js";
import { cellWidth, truncateCells, useTerminalColumns } from "./text-layout.js";
import { formatModelWindow, formatTokenCount } from "./token-format.js";
import { resolveSemanticPalette, useTheme, type ColorMode, type SemanticPalette } from "./theme.js";
import { contextLevel, contextLevelColor, usageColor, type ContextLevel } from "./usage-color.js";

const REMOTE_TEXT = "⇄ remote";
const SHORTCUT_TEXT = "? for shortcuts";
const INTERRUPT_TEXT = "Esc to interrupt";
const CANCEL_BUILDERS_TEXT = "Esc to cancel builders";
const CYCLE_TEXT = " (shift+tab to cycle)";
const SEP = " · ";

export interface ModeDisplay {
  prefix: string;
  label: string;
  color?: string;
  dim?: boolean;
}

interface BuiltinModeStyle {
  prefix: string;
  label: string;
  tone?: "statusSuccess" | "statusWarning" | "plan";
  dim?: boolean;
}

const BUILTIN_MODES = new Map<string, BuiltinModeStyle>([
  ["accept-edits", { prefix: "▸▸", label: "accept-edits", tone: "statusSuccess" }],
  ["auto", { prefix: "▸▸", label: "auto", tone: "statusWarning" }],
  ["plan", { prefix: "▸▸", label: "plan", tone: "plan" }],
  ["default", { prefix: "▸", label: "default", dim: true }],
]);

function builtinModeColor(
  tone: NonNullable<BuiltinModeStyle["tone"]>,
  colorMode: ColorMode,
  semantic?: SemanticPalette,
): string | undefined {
  const palette = semantic ?? resolveSemanticPalette(colorMode);
  if (tone === "plan") return colorMode === "ansi16" ? "blue" : palette.link;
  return palette[tone];
}

export function formatModeDisplay(
  modeId: string,
  availableModes: readonly AvailableMode[],
  options?: { customColor?: string; colorMode?: ColorMode; semantic?: SemanticPalette },
): ModeDisplay {
  const colorMode = options?.colorMode ?? "truecolor";
  const builtin = BUILTIN_MODES.get(modeId);
  if (builtin) {
    if (builtin.dim) {
      return { prefix: builtin.prefix, label: builtin.label, dim: true };
    }
    const color =
      colorMode === "none" || !builtin.tone ? undefined : builtinModeColor(builtin.tone, colorMode, options?.semantic);
    return { prefix: builtin.prefix, label: builtin.label, color };
  }
  const name = availableModes.find((m) => m.id === modeId)?.name ?? modeId;
  const color = colorMode === "none" ? undefined : options && "customColor" in options ? options.customColor : "cyan";
  return { prefix: "▸▸", label: name, color };
}

export interface StatusLineContextDisplay {
  text: string;
  level: ContextLevel;
}

/**
 * Format context usage in compact token units (`Ctx: 42k / 1M` or `Ctx: 42k`)
 * and the context level (0-3) of its auto-compact percentage, used for coloring.
 */
export function formatStatusLineContext(
  contextUsage: ContextUsage | null,
  launchAutoCompact: ParsedAutoCompactOverride | null,
): StatusLineContextDisplay {
  if (!contextUsage) {
    return { text: "Ctx: —", level: 0 };
  }
  const { windowTokens } = resolveAutoCompactWindow(contextUsage.size, launchAutoCompact);
  const pct = computeAutoCompactPercent(contextUsage.used, windowTokens);
  const usedText = formatTokenCount(contextUsage.used);
  const text = windowTokens > 0 ? `Ctx: ${usedText} / ${formatModelWindow(windowTokens)}` : `Ctx: ${usedText}`;
  return { text, level: contextLevel(pct) };
}

export interface BackgroundAttention {
  needsApproval: number;
  needsInput: number;
}

export function formatBackgroundAttention(
  attention: BackgroundAttention | null | undefined,
): { text: string; kind: "approval" | "input" } | null {
  if (!attention) return null;
  if (attention.needsApproval > 0) {
    return { text: `◆ ${attention.needsApproval} needs approval`, kind: "approval" };
  }
  if (attention.needsInput > 0) {
    return {
      text: `◈ ${attention.needsInput} ${attention.needsInput === 1 ? "needs" : "need"} input`,
      kind: "input",
    };
  }
  return null;
}

export interface OrchestratorFooterStatus {
  plannerLabel: string;
  builderLabel: string;
  activeBuilders: number;
  maxParallel: number;
  cacheStatus: "warm" | "expiring" | "cold";
  /**
   * `ready`: agy listed `delegate_task` for this session, so the builder count means
   * something. `waiting`: the shim was attached but agy has not listed the tool.
   * `not-attached`: the session is labeled a Planner but has no shim. Default `ready`.
   */
  readiness?: "ready" | "waiting" | "not-attached";
}

function formatOrchestratorNotReady(status: OrchestratorFooterStatus): string | null {
  if (status.readiness === "waiting") return "Orch: waiting for agy";
  if (status.readiness === "not-attached") return "Orch: not attached";
  return null;
}

function formatOrchestratorFull(status: OrchestratorFooterStatus): string {
  return (
    formatOrchestratorNotReady(status) ??
    `Orch: ${status.plannerLabel} → ${status.builderLabel} · ${status.activeBuilders}/${status.maxParallel} builders · cache: ${status.cacheStatus}`
  );
}

function formatOrchestratorCompact(status: OrchestratorFooterStatus): string {
  return (
    formatOrchestratorNotReady(status) ?? `Orch: ${status.activeBuilders}/${status.maxParallel} · ${status.cacheStatus}`
  );
}

export interface FooterPlanInput {
  columns: number;
  modeText: string;
  canCycle: boolean;
  hintText: string;
  /** True when `hintText` is a transient notice, which is never dropped. */
  hintIsNotice: boolean;
  orchestratorFullText?: string | null;
  orchestratorCompactText?: string | null;
  attentionText?: string | null;
  remoteText: string | null;
  usageText: string | null;
  ctxText: string;
}

export interface FooterPlan {
  modeText: string;
  /** False when the mode is hidden so a notice can show. */
  showMode: boolean;
  /** The hint, truncated when a notice is cut. */
  hintText: string;
  showCycle: boolean;
  showHint: boolean;
  orchestratorText?: string;
  showAttention: boolean;
  showRemote: boolean;
  showUsage: boolean;
}

/**
 * Decide which footer segments fit on one row. Drop order: cycle hint,
 * compact orchestrator, remote, usage, default hint, orchestrator, then
 * background attention (only if even mode + attention + ctx cannot fit).
 * A notice is never dropped and instead replaces the mode. Ctx always stays.
 */
export function planFooter(input: FooterPlanInput): FooterPlan {
  const {
    columns,
    modeText,
    hintText,
    hintIsNotice,
    orchestratorFullText = null,
    orchestratorCompactText = null,
    attentionText = null,
    remoteText,
    usageText,
    ctxText,
  } = input;
  const plan: FooterPlan = {
    modeText,
    showMode: true,
    hintText,
    showCycle: input.canCycle,
    showHint: hintText.length > 0,
    ...(orchestratorFullText !== null ? { orchestratorText: orchestratorFullText } : {}),
    showAttention: attentionText !== null,
    showRemote: remoteText !== null,
    showUsage: usageText !== null,
  };
  const fits = (): boolean => {
    const left =
      (plan.showMode ? cellWidth(plan.modeText) : 0) +
      (plan.showCycle ? cellWidth(CYCLE_TEXT) : 0) +
      (plan.showHint ? cellWidth(plan.showMode ? SEP + plan.hintText : plan.hintText) : 0);
    const right = [
      plan.orchestratorText ?? null,
      plan.showAttention ? attentionText : null,
      plan.showRemote ? remoteText : null,
      plan.showUsage ? usageText : null,
      ctxText,
    ]
      .filter((t): t is string => t !== null)
      .join(SEP);
    return left + 2 + cellWidth(right) <= columns - 2;
  };
  const drops: Array<() => void> = [
    () => (plan.showCycle = false),
    () => {
      if (plan.orchestratorText !== undefined && orchestratorCompactText !== null) {
        plan.orchestratorText = orchestratorCompactText;
      }
    },
    () => (plan.showRemote = false),
    () => (plan.showUsage = false),
    () => {
      if (!hintIsNotice) plan.showHint = false;
    },
    () => {
      delete plan.orchestratorText;
    },
    () => (plan.showAttention = false),
  ];
  for (const drop of drops) {
    if (fits()) return plan;
    drop();
  }
  if (fits()) return plan;
  const cells = Math.max(1, columns - 4 - cellWidth(ctxText));
  if (hintIsNotice) {
    plan.showMode = false;
    if (!fits()) plan.hintText = truncateCells(hintText, cells);
  } else {
    plan.modeText = truncateCells(modeText, cells);
  }
  return plan;
}

export interface FooterProps {
  modeId: string;
  availableModes: readonly AvailableMode[];
  contextUsage: ContextUsage | null;
  /** Active model id, used to pick the quota pool to show. */
  modelId?: string;
  /** Transient notice (e.g. "Press Ctrl+C again to exit"); replaces the hint. */
  notice?: string | null;
  isTurnRunning?: boolean;
  /** True when the active Planner has queued or running background Builders while idle. */
  hasActiveBackgroundTasks?: boolean;
  quotaState?: QuotaViewState | null;
  remoteActive?: boolean;
  /** Background sessions waiting for approval or user input/error. */
  backgroundAttention?: BackgroundAttention | null;
  /** Orchestrator status summary; omitted when orchestrator is disabled. */
  orchestratorStatus?: OrchestratorFooterStatus;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  columns?: number;
}

/** The single bottom row: mode and hint on the left, orchestrator, remote, quota and Ctx on the right. */
export const Footer = React.memo(function Footer({
  modeId,
  availableModes,
  contextUsage,
  modelId,
  notice = null,
  isTurnRunning = false,
  hasActiveBackgroundTasks = false,
  quotaState = null,
  remoteActive = false,
  backgroundAttention = null,
  orchestratorStatus,
  launchAutoCompact,
  columns: overrideColumns,
}: FooterProps): React.JSX.Element {
  const theme = useTheme();
  const columns = useTerminalColumns(overrideColumns);
  const display = formatModeDisplay(modeId, availableModes, {
    customColor: theme.accent,
    colorMode: theme.colorMode,
    semantic: theme.semantic,
  });
  const { text: ctxText, level: ctxLevel } = formatStatusLineContext(contextUsage, launchAutoCompact);
  const quota = formatStatusLineQuota(quotaState, modelId ? { modelId } : {});
  const attention = formatBackgroundAttention(backgroundAttention);
  const showHints = useShowHints();
  const interrupt = isTurnRunning ? INTERRUPT_TEXT : hasActiveBackgroundTasks ? CANCEL_BUILDERS_TEXT : null;
  const hintText = notice ?? interrupt ?? (showHints ? SHORTCUT_TEXT : "");
  const orchestratorFullText = orchestratorStatus ? formatOrchestratorFull(orchestratorStatus) : null;
  const orchestratorCompactText = orchestratorStatus ? formatOrchestratorCompact(orchestratorStatus) : null;
  const input = {
    columns,
    modeText: `${display.prefix} ${display.label}`,
    canCycle: showHints && availableModes.length > 1,
    hintText,
    hintIsNotice: notice !== null || (!showHints && interrupt !== null),
    orchestratorFullText,
    orchestratorCompactText,
    attentionText: attention?.text ?? null,
    remoteText: remoteActive ? REMOTE_TEXT : null,
    usageText: quota?.text ?? null,
    ctxText,
  };
  let plan = planFooter(input);
  let usageText = input.usageText;
  // In a narrow pane, both windows outrank the idle shortcut.
  if (columns < 60 && quota?.compactText && notice === null && !interrupt) {
    const compact = planFooter({ ...input, usageText: quota.compactText, hintText: "", canCycle: false });
    if (compact.showUsage) {
      plan = compact;
      usageText = quota.compactText;
    }
  }

  const sepColor = theme.semantic.textFaint;
  const mutedColor = theme.semantic.textMuted;
  const orchestratorReady = (orchestratorStatus?.readiness ?? "ready") === "ready";
  const orchestratorColor = !orchestratorReady
    ? theme.semantic.statusWarning
    : orchestratorStatus?.cacheStatus === "expiring"
      ? theme.semantic.statusWarning
      : orchestratorStatus?.cacheStatus === "warm"
        ? theme.semantic.toolSubagent
        : mutedColor;
  const orchestratorDim = orchestratorReady && orchestratorStatus?.cacheStatus === "cold" && !mutedColor;

  return (
    <Box flexDirection="row" flexShrink={0} height={1} justifyContent="space-between" paddingX={1}>
      <Text wrap="truncate">
        {plan.showMode ? (
          <Text color={display.color} dimColor={display.dim} bold={!display.dim}>
            {plan.modeText}
          </Text>
        ) : null}
        {plan.showCycle ? (
          <Text color={sepColor} dimColor={!sepColor}>
            {CYCLE_TEXT}
          </Text>
        ) : null}
        {plan.showHint ? (
          <>
            {plan.showMode ? (
              <Text color={sepColor} dimColor={!sepColor}>
                {SEP}
              </Text>
            ) : null}
            <Text color={notice !== null ? undefined : mutedColor} dimColor={notice === null && !mutedColor}>
              {plan.hintText}
            </Text>
          </>
        ) : null}
      </Text>
      <Text wrap="truncate">
        {plan.orchestratorText ? (
          <>
            <Text color={orchestratorColor} dimColor={orchestratorDim}>
              {plan.orchestratorText}
            </Text>
            <Text color={sepColor} dimColor={!sepColor}>
              {SEP}
            </Text>
          </>
        ) : null}
        {plan.showAttention && attention ? (
          <>
            <Text
              color={attention.kind === "approval" ? theme.semantic.statusWarning : theme.semantic.statusInput}
              bold
            >
              {attention.text}
            </Text>
            <Text color={sepColor} dimColor={!sepColor}>
              {SEP}
            </Text>
          </>
        ) : null}
        {plan.showRemote ? (
          <>
            <Text color={theme.semantic.statusSuccess}>{REMOTE_TEXT}</Text>
            <Text color={sepColor} dimColor={!sepColor}>
              {SEP}
            </Text>
          </>
        ) : null}
        {plan.showUsage && quota ? (
          <>
            <Text color={usageColor(quota.percent, theme.colorMode, theme.semantic)} dimColor={quota.dim}>
              {usageText}
            </Text>
            <Text color={sepColor} dimColor={!sepColor}>
              {SEP}
            </Text>
          </>
        ) : null}
        {/* Bold carries the warning where color cannot (NO_COLOR, ansi16 lookalikes). */}
        <Text
          color={contextLevelColor(ctxLevel, theme.colorMode, theme.semantic)}
          bold={ctxLevel >= 2}
          dimColor={false}
        >
          {ctxText}
        </Text>
      </Text>
    </Box>
  );
});
