import { Box, Text } from "ink";
import React from "react";
import { type EffortLevel, VALID_EFFORT_LEVELS } from "../../domain/models.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import {
  type ChatDetail,
  type FileIconMode,
  type LocalConfig,
  resolveOrchestratorConfig,
} from "../../store/local-config.js";
import type { AvailableMode, AvailableModel } from "../../types/acp.js";
import { useShowHints } from "../hint-preference.js";
import { fitKeyHints, type KeyHint, KeyHints } from "../KeyHints.js";
import { KEYS } from "../shortcuts.js";
import { adjustScrollWindow } from "../slash-menu-layout.js";
import { cellWidth } from "../text-layout.js";
import { useTheme } from "../theme.js";
import { splitSingleLineCursor } from "../use-single-line-input.js";

export const EFFORT_CYCLE: readonly (EffortLevel | undefined)[] = [undefined, ...VALID_EFFORT_LEVELS];

export const FILE_ICON_CYCLE: readonly FileIconMode[] = ["unicode", "nerd", "off"];

const CHAT_DETAIL_NOTES: Record<ChatDetail, string> = {
  minimal: "Answers & checklists only",
  balanced: "Grouped action summaries",
  detailed: "All thoughts & tool calls",
};

export interface ConfigListLayout {
  showTopLine: boolean;
  listBudget: number | null;
  windowCap: number;
}

export function resolveConfigListLayout({
  rowCount,
  editingAutoCompact,
  editError,
  searchQueryLength,
  searchFocused,
  contentBudget,
}: {
  rowCount: number;
  editingAutoCompact: boolean;
  editError: string | null;
  searchQueryLength: number;
  searchFocused: boolean;
  contentBudget: number | null;
}): ConfigListLayout {
  const showTopLine =
    editingAutoCompact || contentBudget === null || contentBudget >= 4 || searchQueryLength > 0 || searchFocused;

  const topLinesCount =
    (showTopLine ? 1 : 0) + (editingAutoCompact && editError && (contentBudget === null || contentBudget >= 2) ? 1 : 0);

  const listBudget = contentBudget === null ? null : Math.max(0, contentBudget - topLinesCount);

  const windowCap = listBudget === null || rowCount <= listBudget ? Math.max(1, rowCount) : Math.max(1, listBudget - 1);

  return { showTopLine, listBudget, windowCap };
}

export interface ConfigSettingRow {
  id:
    | "setup"
    | "quota"
    | "notifications"
    | "motion"
    | "model"
    | "mode"
    | "effort"
    | "header"
    | "headersize"
    | "chrome"
    | "theme"
    | "colorblind"
    | "showHints"
    | "sharedCheckoutWarning"
    | "fileCheckpoints"
    | "fileicons"
    | "chatdetail"
    | "autocompact"
    | "orchestrator"
    | "orchestrator_max_parallel"
    | "orchestrator_builder_effort"
    | "orchestrator_keepalive";
  label: string;
  value: string;
  note?: string;
  searchText: string;
}

export interface ConfigCatalog {
  models: readonly AvailableModel[];
  modes: readonly AvailableMode[];
}

export function motionForcedBy(env: NodeJS.ProcessEnv): string | null {
  const reduced = env.SUPERGRAVITY_REDUCED_MOTION;
  if (reduced === "1" || reduced === "true") return "SUPERGRAVITY_REDUCED_MOTION";
  if (env.NO_COLOR) return "NO_COLOR";
  if (env.TERM === "dumb") return "TERM=dumb";
  if (env.FORCE_COLOR === "0") return "FORCE_COLOR=0";
  return null;
}

export function buildConfigRows(
  localConfig: LocalConfig,
  launchAutoCompact: ParsedAutoCompactOverride | null,
  catalog: ConfigCatalog,
  env: NodeJS.ProcessEnv = process.env,
): ConfigSettingRow[] {
  const motionForced = motionForcedBy(env);
  const model = catalog.models.find((m) => m.modelId === localConfig.defaultModel);
  const mode = catalog.modes.find((m) => m.id === localConfig.defaultMode);
  const orchestrator = resolveOrchestratorConfig(localConfig);
  const builderEffort = orchestrator.builder.effort ?? "medium";
  return [
    {
      id: "model",
      label: "Default model",
      value: localConfig.defaultModel
        ? localConfig.defaultRole === "planner" && orchestrator.enabled
          ? `Orchestrator (${model?.name ?? localConfig.defaultModel})`
          : (model?.name ?? localConfig.defaultModel)
        : "agy default",
      note: "Model for new sessions",
      searchText: "default model",
    },
    {
      id: "mode",
      label: "Default mode",
      value: mode?.name ?? localConfig.defaultMode,
      note: mode?.description || "Permission mode for new sessions",
      searchText: "default mode permission",
    },
    {
      id: "quota",
      label: "Quota polling",
      value: localConfig.quotaEnabled ? "on" : "off",
      note: "Poll account quota via agy usage",
      searchText: "quota polling usage",
    },
    {
      id: "effort",
      label: "Default effort",
      value: localConfig.defaultEffort ?? "default",
      note: "Reasoning effort for new sessions",
      searchText: "default effort thought reasoning",
    },
    {
      id: "header",
      label: "Session header",
      value: localConfig.stickyHeader ? "pinned" : "scroll with chat",
      note: "Keep header pinned or scroll with chat",
      searchText: "session header sticky pinned scroll",
    },
    {
      id: "headersize",
      label: "Header size",
      value: localConfig.headerSize,
      note: "full or small (text-only)",
      searchText: "header size full small compact",
    },
    {
      id: "chrome",
      label: "Chrome",
      value: localConfig.chrome,
      note: "compact: one-line header, borderless prompt",
      searchText: "chrome compact standard borders rows",
    },
    {
      id: "fileicons",
      label: "File icons",
      value: localConfig.fileIcons,
      note: "unicode, nerd (needs a Nerd Font) or off",
      searchText: "file icons nerd unicode glyph",
    },
    {
      id: "chatdetail",
      label: "Chat view",
      value: localConfig.chatDetail,
      note: CHAT_DETAIL_NOTES[localConfig.chatDetail] + (localConfig.showHints ? " (Ctrl+O to expand)" : ""),
      searchText: "chat view focus minimal balanced detailed thinking",
    },
    {
      id: "autocompact",
      label: "Auto-compact threshold",
      value: localConfig.autoCompactOverride ?? "default (400K)",
      ...(localConfig.autoCompactOverride !== launchAutoCompact?.normalized ? { note: "Applies on next launch" } : {}),
      searchText: "auto-compact threshold compact window",
    },
    {
      id: "notifications",
      label: "Notifications",
      value: localConfig.notifications !== false ? "on" : "off",
      note: "Terminal bell/alert when a background session needs attention",
      searchText: "notifications bell alert background attention",
    },
    {
      id: "motion",
      label: "Reduced motion",
      value: motionForced ? `on (${motionForced})` : localConfig.reducedMotion === true ? "on" : "off",
      note: motionForced
        ? `Forced on by ${motionForced}; the toggle has no effect`
        : "Stop the mascot pulse and effort shimmer",
      searchText: "reduced motion animation accessibility",
    },
    {
      id: "theme",
      label: "Theme",
      value: localConfig.theme,
      note: "auto (detect terminal), dark or light",
      searchText: "theme dark light auto background appearance color",
    },
    {
      id: "colorblind",
      label: "Colorblind palette",
      value: localConfig.colorblind ? "on" : "off",
      note: "Okabe-Ito colors for diffs and statuses",
      searchText: "colorblind palette accessibility okabe ito deuteranopia protanopia",
    },
    {
      id: "showHints",
      label: "Show hints",
      value: localConfig.showHints ? "on" : "off",
      note: "Show keyboard shortcuts in prompts and menus",
      searchText: "show hints shortcuts keyboard",
    },
    {
      id: "sharedCheckoutWarning",
      label: "Shared checkout warning",
      value: localConfig.sharedCheckoutWarning ? "on" : "off",
      note: "Warn in Agents view when another session runs in the same checkout",
      searchText: "shared checkout warning agents worktree",
    },
    {
      id: "fileCheckpoints",
      label: "File checkpoints",
      value: localConfig.fileCheckpoints ? "on" : "off",
      note: "Save local file snapshots before turns for /restore",
      searchText: "file checkpoints restore snapshot backup local",
    },
    {
      id: "orchestrator",
      label: "Orchestrator",
      value: orchestrator.enabled ? "on" : "off",
      note: "Planner/builder sub-agent orchestration",
      searchText: "orchestrator subagents planner builder",
    },
    {
      id: "orchestrator_max_parallel",
      label: "Max parallel builders",
      value: String(orchestrator.maxParallel),
      note: "Concurrent builder sessions (1-8)",
      searchText: "max parallel builders subagents concurrency",
    },
    {
      id: "orchestrator_builder_effort",
      label: "Builder effort",
      value: builderEffort,
      note:
        builderEffort === "xhigh"
          ? "Warning: xhigh on builders can erase tier-spread savings"
          : "Reasoning effort for builder sub-agents",
      searchText: "builder effort orchestrator subagents reasoning",
    },
    {
      id: "orchestrator_keepalive",
      label: "Planner keepalive",
      value: orchestrator.plannerCacheKeepalive.enabled
        ? orchestrator.plannerCacheKeepalive.onlyWhileBuildersActive
          ? "on (while builders active)"
          : "on"
        : "off",
      note: "Keep planner cache warm during long builder runs",
      searchText: "planner cache keepalive orchestrator",
    },
    {
      id: "setup",
      label: "Welcome setup",
      value: "Open →",
      note: "Preview appearance and accessibility settings",
      searchText: "first launch preview appearance accessibility",
    },
  ];
}

const AUTO_COMPACT_EDIT_HINTS: readonly KeyHint[] = [
  { keys: KEYS.enter, action: "save" },
  { keys: KEYS.esc, action: "cancel" },
];

const EDIT_LABEL = "Auto-compact threshold: ";
const LAUNCH_NOTICE = " · Applies on next launch";

function AutoCompactHints({ remaining }: { remaining: number }): React.JSX.Element | null {
  const hintBudget = remaining - cellWidth(" ()");
  if (fitKeyHints(AUTO_COMPACT_EDIT_HINTS, hintBudget).length === 0) return null;
  const showNotice =
    fitKeyHints(AUTO_COMPACT_EDIT_HINTS, hintBudget - cellWidth(LAUNCH_NOTICE)).length ===
    AUTO_COMPACT_EDIT_HINTS.length;
  return (
    <>
      <Text dimColor>{" ("}</Text>
      <KeyHints hints={AUTO_COMPACT_EDIT_HINTS} maxWidth={hintBudget} />
      <Text dimColor>{showNotice ? `${LAUNCH_NOTICE})` : ")"}</Text>
    </>
  );
}

export function ConfigTabView({
  innerColumns,
  rows,
  selectedIndex,
  windowStart,
  searchQuery,
  searchCursor = searchQuery.length,
  searchFocused,
  editingAutoCompact,
  editBuffer,
  editCursor = editBuffer.length,
  editError,
  contentBudget,
  listLayout,
}: {
  innerColumns: number;
  rows: readonly ConfigSettingRow[];
  selectedIndex: number;
  windowStart: number;
  searchQuery: string;
  searchCursor?: number;
  searchFocused: boolean;
  editingAutoCompact: boolean;
  editBuffer: string;
  editCursor?: number;
  editError: string | null;
  contentBudget: number | null;
  listLayout: ConfigListLayout;
}): React.JSX.Element {
  const showHints = useShowHints();
  const { accent, semantic } = useTheme();
  if (contentBudget !== null && contentBudget <= 0) {
    return <Box />;
  }

  const { showTopLine, listBudget, windowCap } = listLayout;

  let visibleRows: readonly ConfigSettingRow[] = rows;
  let visibleStart = 0;
  let aboveCount = 0;
  let belowCount = 0;

  if (listBudget !== null && rows.length > 0) {
    if (listBudget === 0) {
      visibleRows = [];
    } else if (rows.length <= listBudget) {
      visibleRows = rows;
    } else if (listBudget === 1) {
      const idx = Math.max(0, Math.min(selectedIndex, rows.length - 1));
      visibleRows = [rows[idx]!];
      visibleStart = idx;
    } else {
      const clampedStart = adjustScrollWindow(windowStart, selectedIndex, rows.length, windowCap);
      visibleRows = rows.slice(clampedStart, clampedStart + windowCap);
      visibleStart = clampedStart;
      aboveCount = clampedStart;
      belowCount = Math.max(0, rows.length - (clampedStart + visibleRows.length));
    }
  }

  const indicatorParts = [
    aboveCount > 0 ? `↑ ${aboveCount} more` : null,
    belowCount > 0 ? `↓ ${belowCount} more` : null,
  ].filter(Boolean);
  const indicatorLine = indicatorParts.join(" · ");
  const labelWidth = Math.max(0, ...rows.map((row) => row.label.length + 1));
  const editParts = splitSingleLineCursor(editBuffer, editCursor);
  const searchParts = splitSingleLineCursor(searchQuery, searchCursor);

  return (
    <Box flexDirection="column" overflow="hidden">
      {showTopLine ? (
        editingAutoCompact ? (
          <Box flexDirection="column" overflow="hidden">
            <Text wrap="truncate">
              <Text bold>{EDIT_LABEL}</Text>
              <Text>{editParts.before}</Text>
              <Text inverse>{editParts.atCursor}</Text>
              <Text>{editParts.after}</Text>
              {editError && contentBudget === 1 ? (
                <Text color={semantic.statusError}>{` · ${editError}`}</Text>
              ) : (
                <AutoCompactHints
                  remaining={innerColumns - cellWidth(EDIT_LABEL) - cellWidth(editBuffer) - (editParts.atEnd ? 1 : 0)}
                />
              )}
            </Text>
            {editError && (contentBudget === null || contentBudget >= 2) ? (
              <Text color={semantic.statusError} wrap="truncate">
                {editError}
              </Text>
            ) : null}
          </Box>
        ) : (
          <Text wrap="truncate">
            <Text dimColor>Search: </Text>
            {searchFocused ? (
              <>
                <Text>{searchParts.before}</Text>
                <Text inverse>{searchParts.atCursor}</Text>
                <Text>{searchParts.after}</Text>
              </>
            ) : (
              <Text>{searchQuery.length > 0 ? searchQuery : showHints ? "(type or / to filter)" : ""}</Text>
            )}
          </Text>
        )
      ) : null}

      {listBudget === 0 ? null : rows.length === 0 ? (
        <Text dimColor wrap="truncate">
          {`No settings match "${searchQuery}".`}
        </Text>
      ) : (
        <Box flexDirection="column" overflow="hidden">
          {visibleRows.map((item, idx) => {
            const actualIndex = visibleStart + idx;
            const isSelected = actualIndex === selectedIndex;
            const showNote =
              item.id === "autocompact" ||
              item.id === "orchestrator_builder_effort" ||
              contentBudget === null ||
              contentBudget >= 5;
            return (
              <Box key={item.id} flexDirection="row" gap={1} overflow="hidden">
                <Box flexShrink={0}>
                  <Text color={isSelected ? accent : undefined} bold={isSelected}>
                    {`${isSelected ? "❯" : " "} ${`${item.label}:`.padEnd(labelWidth)} `}
                  </Text>
                  <Text color={isSelected ? semantic.statusSuccess : undefined}>{item.value}</Text>
                </Box>
                {showNote && item.note ? (
                  <Box flexShrink={1} overflow="hidden">
                    <Text dimColor wrap="truncate">
                      {`· ${item.note}`}
                    </Text>
                  </Box>
                ) : null}
              </Box>
            );
          })}
          {indicatorLine ? (
            <Text dimColor wrap="truncate">
              {indicatorLine}
            </Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
}
