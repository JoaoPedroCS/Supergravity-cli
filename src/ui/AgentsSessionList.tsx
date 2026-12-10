import React from "react";
import { Box, Text } from "ink";
import type { SessionLocalMetaMap } from "../store/local-session-meta.js";
import { resolveSessionDisplayTitle } from "../store/session-title.js";
import type { BadgeSummary, SessionBadge } from "../types/acp.js";
import { resolveValidSessionColor } from "./session-colors.js";
import { SessionLabel } from "./SessionLabel.js";
import { truncateText } from "./slash-menu-layout.js";
import { useTheme, type SemanticPalette } from "./theme.js";

export type AgentListLine =
  | { kind: "heading"; label: string }
  | { kind: "open"; badge: BadgeSummary }
  | { kind: "pending" };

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

export function groupAgentBadges(
  badges: readonly BadgeSummary[],
): Array<{ key: AgentGroupKey; badges: BadgeSummary[] }> {
  const grouped: Record<AgentGroupKey, BadgeSummary[]> = {
    needsInput: [],
    working: [],
    idle: [],
  };
  for (const badge of badges) {
    grouped[BADGE_GROUP[badge.badge]].push(badge);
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
  effectiveColumns: number;
  accent: string;
}

function resolveBadgeColor(
  badge: SessionBadge,
  semantic: SemanticPalette,
  accent: string,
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
                  Turn cancelled. Ctrl+X again within 2s closes and removes the session; Esc keeps it
                </Text>
              </Box>
            );
          case "open": {
            const { badge } = line;
            const isSelected = badge.sessionId === resolvedKey;
            const isActive =
              badge.isActive || badge.sessionId === activeSessionId;
            const displayTitle = resolveSessionDisplayTitle({
              sessionId: badge.sessionId,
              title: badge.title,
              firstPrompt: badge.firstPrompt,
              overrideTitle:
                localMeta?.[badge.sessionId]?.title ?? badge.overrideTitle,
            });
            const accentColor = resolveValidSessionColor(
              localMeta?.[badge.sessionId]?.color,
            );
            const progress = stepProgress?.[badge.sessionId];
            const progressText = progress
              ? `${progress.done}/${progress.total}`
              : "";
            const showBadge =
              badge.badge !== "Working" && badge.badge !== "Idle";
            const reserved =
              2 +
              (showBadge ? badge.badge.length + 3 : 0) +
              (isActive ? 10 : 0) +
              (progressText ? progressText.length + 1 : 0) +
              2;
            const titleText = truncateText(
              displayTitle.text,
              Math.max(8, effectiveColumns - 4 - reserved),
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
