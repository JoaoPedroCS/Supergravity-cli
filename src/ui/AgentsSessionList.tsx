import React from "react";
import { Box, Text } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, SessionBadge } from "../types/acp.js";
import type { CheckoutMark } from "./checkout-sharing.js";
import type { SessionPreviewInfo } from "./AgentsHeader.js";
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

const AGENT_GROUP_ORDER: readonly AgentGroupKey[] = [
  "needsInput",
  "working",
  "idle",
];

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

export function resolveBadgeParentId(
  badge: BadgeSummary,
  localMeta?: SessionLocalMetaMap,
): string | undefined {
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
  return AGENT_GROUP_ORDER.flatMap((key) =>
    grouped[key].length > 0 ? [{ key, badges: grouped[key] }] : [],
  );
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

function CheckoutMarkText({ ref: refText, tag, color }: { ref: string | null; tag: string | null; color: string | undefined }) {
  return (
    <>
      {refText ? <Text dimColor wrap="truncate">{refText}</Text> : null}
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
                    : `Close "${badgeTitle(line.badge, localMeta).text}"? Ctrl+X again within 2s · Esc keeps it`}
                </Text>
              </Box>
            );
          case "open": {
            const { badge, nested = false, isBuilder = false } = line;
            const isSelected = badge.sessionId === resolvedKey;
            const isActive =
              badge.isActive || badge.sessionId === activeSessionId;
            const displayTitle = badgeTitle(badge, localMeta);
            const accentColor = resolveValidSessionColor(
              localMeta?.[badge.sessionId]?.color,
            );
            const progress = stepProgress?.[badge.sessionId];
            const progressText = progress
              ? `${progress.done}/${progress.total}`
              : "";
            const showBadge =
              badge.badge !== "Working" && badge.badge !== "Idle";

            if (isBuilder) {
              const preview = sessionPreviews?.[badge.sessionId];
              const fallbackModel = preview?.modelId || localMeta?.[badge.sessionId]?.modelId;
              const rawLabel =
                !displayTitle.isPlaceholder
                  ? displayTitle.text
                  : fallbackModel
                    ? formatShortModelLabel(fallbackModel, preview?.availableModels)
                    : displayTitle.text;
              const prefix = nested ? "  └ Builder · " : "Builder · ";
              const builderStatusText = showBadge
                ? null
                : badge.badge === "Working"
                  ? "· working"
                  : `· ${builderTtl?.[badge.sessionId] ?? "idle"}`;
              const reserved =
                2 +
                prefix.length +
                (showBadge ? badge.badge.length + 3 : 0) +
                (builderStatusText ? builderStatusText.length + 1 : 0) +
                (isActive ? 10 : 0) +
                (progressText ? progressText.length + 1 : 0) +
                2;
              const checkoutFit = fitCheckoutMark(
                checkoutMarks?.get(badge.sessionId),
                cellWidth(rawLabel),
                effectiveColumns - 4 - reserved,
              );
              const labelText = truncateCells(
                rawLabel,
                Math.max(8, effectiveColumns - 4 - reserved - checkoutFit.columns),
              );
              return (
                <Box key={badge.sessionId} flexDirection="row" gap={1}>
                  <Text color={isSelected ? accent : undefined}>
                    {isSelected ? "›" : " "}
                  </Text>
                  <Text wrap="truncate">
                    {nested ? <Text dimColor>{"  └ "}</Text> : null}
                    <Text color={semantic.toolSubagent} bold={isSelected}>
                      {"Builder · "}
                    </Text>
                    <SessionLabel
                      text={labelText}
                      color={accentColor}
                      isPlaceholder={false}
                      selected={isSelected}
                    />
                  </Text>
                  <CheckoutMarkText ref={checkoutFit.ref} tag={checkoutFit.tag} color={semantic.statusWarning} />
                  {showBadge ? (
                    <Text color={resolveBadgeColor(badge.badge, semantic, accent)}>
                      [{badge.badge}]
                    </Text>
                  ) : builderStatusText ? (
                    <Text
                      color={badge.badge === "Working" ? semantic.toolSubagent : undefined}
                      dimColor={badge.badge !== "Working"}
                    >
                      {builderStatusText}
                    </Text>
                  ) : null}
                  {progressText ? <Text dimColor>{progressText}</Text> : null}
                  {isActive ? <Text dimColor>· current</Text> : null}
                </Box>
              );
            }

            const reserved =
              2 +
              (showBadge ? badge.badge.length + 3 : 0) +
              (isActive ? 10 : 0) +
              (progressText ? progressText.length + 1 : 0) +
              2;
            const checkoutFit = fitCheckoutMark(
              checkoutMarks?.get(badge.sessionId),
              cellWidth(displayTitle.text),
              effectiveColumns - 4 - reserved,
            );
            const titleText = truncateCells(
              displayTitle.text,
              Math.max(8, effectiveColumns - 4 - reserved - checkoutFit.columns),
            );
            return (
              <Box key={badge.sessionId} flexDirection="row" gap={1}>
                <Text color={isSelected ? accent : undefined}>
                  {isSelected ? "›" : " "}
                </Text>
                <SessionLabel
                  text={titleText}
                  color={accentColor}
                  isPlaceholder={displayTitle.isPlaceholder}
                  selected={isSelected}
                />
                <CheckoutMarkText ref={checkoutFit.ref} tag={checkoutFit.tag} color={semantic.statusWarning} />
                {showBadge ? (
                  <Text color={resolveBadgeColor(badge.badge, semantic, accent)}>
                    [{badge.badge}]
                  </Text>
                ) : null}
                {progressText ? <Text dimColor>{progressText}</Text> : null}
                {isActive ? <Text dimColor>· current</Text> : null}
              </Box>
            );
          }
        }
      })}
    </>
  );
});
