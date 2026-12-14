import React from "react";
import { Box, Text } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, SessionBadge } from "../types/acp.js";
import type { CheckoutMark } from "./checkout-sharing.js";
import type { SessionPreviewInfo } from "./AgentsHeader.js";
import { rowText, WIDE_AGENTS_COLUMNS } from "./agent-activity.js";
import { formatShortModelLabel } from "./orchestrator-display.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { cellWidth, truncateCells } from "./text-layout.js";
import { useTheme, type SemanticPalette } from "./theme.js";

export type AgentListLine =
  | { kind: "heading"; label: string }
  | { kind: "open"; badge: BadgeSummary; nested?: boolean; isBuilder?: boolean }
  | { kind: "pending"; badge: BadgeSummary; wasBusy: boolean };

export type AgentGroupKey = "needsInput" | "working" | "idle";

export const AGENT_GROUP_LABELS: Record<AgentGroupKey, string> = {
  needsInput: "Needs input",
  working: "Working",
  idle: "Idle",
};

const AGENT_GROUP_ORDER: readonly AgentGroupKey[] = ["needsInput", "working", "idle"];

const BADGE_GROUP: Record<SessionBadge, AgentGroupKey> = {
  "Needs Input": "needsInput",
  "Needs Approval": "needsInput",
  Error: "needsInput",
  Working: "working",
  Idle: "idle",
  Interrupted: "idle",
};

export function resolveBadgeRole(
  badge: BadgeSummary,
  localMeta?: SessionLocalMetaMap,
): "planner" | "builder" | undefined {
  return badge.role ?? localMeta?.[badge.sessionId]?.role;
}

export function resolveBadgeParentId(badge: BadgeSummary, localMeta?: SessionLocalMetaMap): string | undefined {
  return badge.parentSessionId ?? localMeta?.[badge.sessionId]?.parentSessionId;
}

export function isNestedBuilder(
  badge: BadgeSummary,
  openIds: ReadonlySet<string>,
  localMeta?: SessionLocalMetaMap,
): boolean {
  if (resolveBadgeRole(badge, localMeta) !== "builder") {
    return false;
  }
  const parentId = resolveBadgeParentId(badge, localMeta);
  return parentId !== undefined && parentId !== badge.sessionId && openIds.has(parentId);
}

export function groupAgentBadges(
  badges: readonly BadgeSummary[],
  localMeta?: SessionLocalMetaMap,
): Array<{ key: AgentGroupKey; badges: BadgeSummary[] }> {
  const openIds = new Set(badges.map((b) => b.sessionId));
  const childrenByParent = new Map<string, BadgeSummary[]>();
  const topLevel: BadgeSummary[] = [];

  for (const badge of badges) {
    if (isNestedBuilder(badge, openIds, localMeta)) {
      const parentId = resolveBadgeParentId(badge, localMeta)!;
      const list = childrenByParent.get(parentId);
      if (list) {
        list.push(badge);
      } else {
        childrenByParent.set(parentId, [badge]);
      }
      continue;
    }
    topLevel.push(badge);
  }

  const grouped: Record<AgentGroupKey, BadgeSummary[]> = {
    needsInput: [],
    working: [],
    idle: [],
  };
  for (const badge of topLevel) {
    const bucket = grouped[BADGE_GROUP[badge.badge]];
    bucket.push(badge);
    const children = childrenByParent.get(badge.sessionId);
    if (children) {
      bucket.push(...children);
    }
  }
  return AGENT_GROUP_ORDER.flatMap((key) => (grouped[key].length > 0 ? [{ key, badges: grouped[key] }] : []));
}

export interface AgentsSessionListProps {
  lines: readonly AgentListLine[];
  start: number;
  resolvedKey: string;
  activeSessionId: string | null;
  localMeta?: SessionLocalMetaMap;
  stepProgress?: Record<string, { done: number; total: number }>;
  sessionPreviews?: Readonly<Record<string, SessionPreviewInfo>>;
  builderTtl?: Readonly<Record<string, string>>;
  /** Branch and shared-checkout marks per session (see `computeCheckoutSharing`). */
  checkoutMarks?: ReadonlyMap<string, CheckoutMark>;
  effectiveColumns: number;
  accent: string | undefined;
}

const SHARED_TAG = "⚠ shared";
const SHARED_TAG_SHORT = "⚠";
const MAX_REF_COLUMNS = 20;
/** Title columns kept before the branch, then the word "shared", give way. */
const TITLE_KEEP_COLUMNS = 24;

/**
 * The branch and shared tag that fit beside a title of `titleLength` in `available` columns:
 * the branch goes first, then the tag shortens to ⚠ (it never goes away).
 */
function fitCheckoutMark(
  mark: CheckoutMark | undefined,
  titleLength: number,
  available: number,
): { ref: string | null; tag: string | null; columns: number } {
  if (!mark) return { ref: null, tag: null, columns: 0 };
  const ref = mark.ref ? truncateCells(mark.ref, MAX_REF_COLUMNS) : null;
  const keep = Math.min(titleLength, TITLE_KEEP_COLUMNS);
  const cost = (withRef: boolean, tag: string | null) =>
    (withRef && ref ? cellWidth(ref) + 1 : 0) + (tag ? cellWidth(tag) + 1 : 0);
  const fullTag = mark.shared ? SHARED_TAG : null;
  if (available - cost(true, fullTag) >= keep) return { ref, tag: fullTag, columns: cost(true, fullTag) };
  if (available - cost(false, fullTag) >= keep) return { ref: null, tag: fullTag, columns: cost(false, fullTag) };
  const shortTag = mark.shared ? SHARED_TAG_SHORT : null;
  return { ref: null, tag: shortTag, columns: cost(false, shortTag) };
}

function CheckoutMarkText({
  ref: refText,
  tag,
  color,
}: {
  ref: string | null;
  tag: string | null;
  color: string | undefined;
}) {
  return (
    <>
      {refText ? (
        <Text dimColor wrap="truncate">
          {refText}
        </Text>
      ) : null}
      {tag ? <Text color={color}>{tag}</Text> : null}
    </>
  );
}

function badgeTitle(badge: BadgeSummary, localMeta: SessionLocalMetaMap | undefined) {
  return resolveSessionDisplayTitle({
    sessionId: badge.sessionId,
    title: badge.title,
    firstPrompt: badge.firstPrompt,
    overrideTitle: localMeta?.[badge.sessionId]?.title ?? badge.overrideTitle,
  });
}

function resolveBadgeColor(
  badge: SessionBadge,
  semantic: SemanticPalette,
  accent: string | undefined,
): string | undefined {
  switch (badge) {
    case "Needs Approval":
      return semantic.statusWarning;
    case "Needs Input":
      return semantic.statusInput;
    case "Interrupted":
      return semantic.statusWarning;
    case "Error":
      return semantic.statusError;
    default:
      return accent;
  }
}

export const AgentsSessionList = React.memo(function AgentsSessionList({
  lines,
  start,
  resolvedKey,
  activeSessionId,
  localMeta,
  stepProgress,
  sessionPreviews,
  builderTtl,
  checkoutMarks,
  effectiveColumns,
  accent,
}: AgentsSessionListProps): React.JSX.Element {
  const { semantic } = useTheme();
  return (
    <>
      {lines.map((line, idx) => {
        switch (line.kind) {
          case "heading":
            return (
              <Text key={`h-${line.label}`} bold dimColor wrap="truncate">
                {line.label}
              </Text>
            );
          case "pending":
            return (
              <Box key={`p-${start + idx}`} marginLeft={2}>
                <Text color={semantic.statusWarning} wrap="truncate">
                  {line.wasBusy
                    ? "Turn cancelled. Ctrl+X again within 2s closes and removes the session; Esc keeps it"
                    : `Close "${badgeTitle(line.badge, localMeta).text}"? Ctrl+X again within 2s; Esc keeps it`}
                </Text>
              </Box>
            );
          case "open": {
            const { badge, nested = false, isBuilder = false } = line;
            const isSelected = badge.sessionId === resolvedKey;
            const isActive = badge.isActive || badge.sessionId === activeSessionId;
            const displayTitle = badgeTitle(badge, localMeta);
            const accentColor = resolveValidSessionColor(localMeta?.[badge.sessionId]?.color);
            const progress = stepProgress?.[badge.sessionId];
            const progressText = progress ? `${progress.done}/${progress.total}` : "";
            const showBadge = badge.badge !== "Working" && badge.badge !== "Idle";

            const preview = sessionPreviews?.[badge.sessionId];
            const modelId = preview?.modelIsDefault
              ? undefined
              : preview?.modelId || localMeta?.[badge.sessionId]?.modelId;
            const model = modelId ? rowText(formatShortModelLabel(modelId, preview?.availableModels)) : "";
            const useModelTitle = isBuilder && displayTitle.isPlaceholder && !!model;
            const title = useModelTitle ? model : displayTitle.text;
            const titleWidth = cellWidth(title);
            const mark = checkoutMarks?.get(badge.sessionId);
            const indent = nested ? "  └ " : "";
            let prefix = isBuilder ? "Builder · " : "";
            let status =
              isBuilder && !showBadge
                ? `· ${badge.badge === "Working" ? "working" : (builderTtl?.[badge.sessionId] ?? "idle")}`
                : "";
            let current = isActive;
            let progressLabel = progressText;
            // Keep the selector, title pill, attention and at least the warning glyph.
            const base = effectiveColumns - 4 - 2 - 2 - indent.length - (showBadge ? badge.badge.length + 3 : 0);
            const remaining = () =>
              base -
              prefix.length -
              (status ? status.length + 1 : 0) -
              (current ? 10 : 0) -
              (progressLabel ? progressLabel.length + 1 : 0);
            const minimum = Math.min(8, titleWidth) + (mark?.shared ? cellWidth(SHARED_TAG_SHORT) + 1 : 0);
            if (remaining() < minimum) current = false;
            if (remaining() < minimum) progressLabel = "";
            if (remaining() < minimum) status = "";
            if (remaining() < minimum && isBuilder) prefix = nested ? "" : "B · ";
            const available = remaining();
            const checkoutFit = fitCheckoutMark(mark, titleWidth, available);
            const titleSpace = available - checkoutFit.columns;
            const spare =
              effectiveColumns >= WIDE_AGENTS_COLUMNS ? titleSpace - Math.min(titleWidth, TITLE_KEEP_COLUMNS) : 0;
            // Align the two right-hand columns until the row needs their space.
            const showModel = !useModelTitle && !!model && spare >= 10;
            const modelWidth = spare >= 30 ? 18 : showModel ? Math.min(18, spare - 1) : 0;
            const modelText = showModel ? truncateCells(model, modelWidth) : "";
            const activityWidth = Math.min(36, spare - modelWidth - 2);
            const activity = activityWidth >= 10 ? truncateCells(preview?.activity ?? "", activityWidth) : "";
            const detailsWidth = modelText || activity ? modelWidth + (activityWidth >= 10 ? 1 + activityWidth : 0) : 0;
            const titleText = truncateCells(title, Math.max(1, titleSpace - (detailsWidth ? detailsWidth + 1 : 0)));
            return (
              <Box key={badge.sessionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? accent : undefined}>{isSelected ? "›" : " "}</Text>
                <Text wrap="truncate">
                  {nested ? <Text dimColor>{indent}</Text> : null}
                  {prefix ? (
                    <Text color={semantic.toolSubagent} bold={isSelected}>
                      {prefix}
                    </Text>
                  ) : null}
                  <SessionLabel
                    text={titleText}
                    color={accentColor}
                    isPlaceholder={!isBuilder && displayTitle.isPlaceholder}
                    selected={isSelected}
                  />
                </Text>
                <CheckoutMarkText ref={checkoutFit.ref} tag={checkoutFit.tag} color={semantic.statusWarning} />
                {showBadge ? (
                  <Text color={resolveBadgeColor(badge.badge, semantic, accent)}>[{badge.badge}]</Text>
                ) : null}
                {status ? (
                  <Text
                    color={badge.badge === "Working" ? semantic.toolSubagent : undefined}
                    dimColor={badge.badge !== "Working"}
                  >
                    {status}
                  </Text>
                ) : null}
                {progressLabel ? <Text dimColor>{progressLabel}</Text> : null}
                {current ? <Text dimColor>· current</Text> : null}
                {detailsWidth ? (
                  <Box flexGrow={1} justifyContent="flex-end">
                    <Box width={detailsWidth} gap={1}>
                      <Box width={modelWidth}>
                        <Text dimColor>{modelText}</Text>
                      </Box>
                      {activity ? <Text dimColor>{activity}</Text> : null}
                    </Box>
                  </Box>
                ) : null}
              </Box>
            );
          }
        }
      })}
    </>
  );
});
