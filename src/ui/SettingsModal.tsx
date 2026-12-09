import type { RemoteControl, RemoteControlStatus } from "../acp/remote-control.js";
import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput, useWindowSize } from "ink";
import type { AccountTier, AgentInfo } from "../acp/agent-info.js";
import type { QuotaViewState } from "../acp/quota.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import type { EffortLevel } from "../domain/models.js";
import type {
  ChatDetail,
  FileIconMode,
  HeaderSize,
  LocalConfig,
} from "../store/local-config.js";
import {
  summarizeStats,
  type StatsRange,
  type TurnStatRecord,
} from "../store/local-stats.js";
import type { SessionState } from "../types/acp.js";
import { resolveOuterLayout } from "./settings/outer-layout.js";
import { ConfigTabView } from "./settings/ConfigTab.js";
import { useConfigTab } from "./settings/use-config-tab.js";
import { StatsTabView } from "./settings/StatsTab.js";
import { StatusTabView } from "./settings/StatusTab.js";
import { UsageTabView } from "./settings/UsageTab.js";

export type SettingsTab = "status" | "config" | "usage" | "stats";

export interface SettingsModalProps {
  initialTab: SettingsTab;
  session: SessionState | null;
  overrideTitle?: string;
  workspaceRoot: string;
  appVersion?: string;
  agyVersion?: string;
  agentInfo?: AgentInfo | null;
  accountTier?: AccountTier | null;
  localConfig: LocalConfig;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  remoteControl?: RemoteControl | undefined;
  remoteStatus?: RemoteControlStatus | null;
  statsTurns: readonly TurnStatRecord[];
  maxHeightRows?: number;
  columns?: number;
  onToggleQuota: (enabled: boolean) => void;
  onRefreshQuota: () => void;
  onChangeDefaultModel: (modelId: string | undefined) => void;
  onChangeDefaultMode: (modeId: string) => void;
  onChangeDefaultEffort: (effort: EffortLevel | undefined) => void;
  onChangeStickyHeader: (sticky: boolean) => void;
  onChangeHeaderSize?: (size: HeaderSize) => void;
  onChangeFileIcons?: (mode: FileIconMode) => void;
  onChangeChatDetail?: (detail: ChatDetail) => void;
  onChangeAutoCompactOverride: (override: string | undefined) => void;
  onClose: () => void;
}

const REMOTE_REFRESH_MS = 30_000;

export const SETTINGS_TABS: readonly SettingsTab[] = [
  "status",
  "config",
  "usage",
  "stats",
];

const TAB_LABELS: Record<SettingsTab, string> = {
  status: "Status",
  config: "Config",
  usage: "Usage",
  stats: "Stats",
};

const STATS_RANGES: readonly StatsRange[] = ["all", "7d", "30d"];

const EMPTY_USAGE_SESSION: SessionState = {
  sessionId: "",
  cwd: "",
  additionalDirectories: [],
  status: "idle",
  modelId: "",
  availableModels: [],
  modeId: "",
  availableModes: [],
  thoughtLevel: "",
  availableThoughtLevels: [],
  availableCommands: [],
  entries: [],
  activeTurn: null,
  taskSteps: null,
  pendingPermission: null,
  turnUsage: null,
  contextUsage: null,
};

/**
 * Tabbed Settings overlay modal (`/config`, `/usage`, `/quota`) covering
 * Status, Config, Usage, and Stats with height-aware layout condensation.
 */
export function SettingsModal({
  initialTab,
  session,
  overrideTitle,
  workspaceRoot,
  appVersion,
  agyVersion,
  agentInfo,
  accountTier,
  localConfig,
  launchAutoCompact,
  quotaState,
  remoteControl,
  remoteStatus = null,
  statsTurns,
  maxHeightRows,
  columns,
  onToggleQuota,
  onRefreshQuota,
  onChangeDefaultModel,
  onChangeDefaultMode,
  onChangeDefaultEffort,
  onChangeStickyHeader,
  onChangeHeaderSize,
  onChangeFileIcons,
  onChangeChatDetail,
  onChangeAutoCompactOverride,
  onClose,
}: SettingsModalProps): React.JSX.Element {
  const { columns: windowColumns } = useWindowSize();
  const rawColumns = columns ?? windowColumns;
  const safeColumns =
    Number.isFinite(rawColumns) && rawColumns > 0
      ? Math.floor(rawColumns)
      : 80;

  const layout = resolveOuterLayout(maxHeightRows);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [statsRange, setStatsRange] = useState<StatsRange>("all");

  useEffect(() => {
    if (activeTab === "status") {
      void remoteControl?.refreshIfStale(REMOTE_REFRESH_MS);
    }
  }, [activeTab, remoteControl]);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const summary = useMemo(
    () => summarizeStats(statsTurns, statsRange),
    [statsTurns, statsRange],
  );

  const catalog = useMemo(
    () => ({
      models: session?.availableModels ?? [],
      modes: session?.availableModes ?? [],
    }),
    [session?.availableModels, session?.availableModes],
  );
  const config = useConfigTab({
    localConfig,
    launchAutoCompact,
    contentBudget: layout.contentBudget,
    catalog,
    onToggleQuota,
    onChangeDefaultModel,
    onChangeDefaultMode,
    onChangeDefaultEffort,
    onChangeStickyHeader,
    ...(onChangeHeaderSize ? { onChangeHeaderSize } : {}),
    ...(onChangeFileIcons ? { onChangeFileIcons } : {}),
    ...(onChangeChatDetail ? { onChangeChatDetail } : {}),
    onChangeAutoCompactOverride,
  });

  const switchTab = (delta: -1 | 1): void => {
    setActiveTab((prevTab) => {
      const currentIdx = SETTINGS_TABS.indexOf(prevTab);
      const nextIdx =
        (currentIdx + delta + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      return SETTINGS_TABS[nextIdx]!;
    });
    config.reset();
  };

  useInput((input, key) => {
    // Config tab: inline editor, search and row navigation own the keyboard.
    if (activeTab === "config") {
      config.handleInput(input, key, { switchTab, onClose });
      return;
    }

    // Shared tab & modal controls on Status / Usage / Stats
    if (key.escape) {
      onClose();
      return;
    }

    if (key.leftArrow) {
      switchTab(-1);
      return;
    }
    if (key.rightArrow) {
      switchTab(1);
      return;
    }

    if (
      activeTab === "usage" &&
      !key.ctrl &&
      !key.meta &&
      (input === "r" || input === "R")
    ) {
      onRefreshQuota();
      return;
    }

    if (
      activeTab === "stats" &&
      !key.ctrl &&
      !key.meta &&
      (input === "t" || input === "T")
    ) {
      setStatsRange((prev) => {
        const idx = STATS_RANGES.indexOf(prev);
        return STATS_RANGES[(idx + 1) % STATS_RANGES.length]!;
      });
    }
  });

  const rightHeaderHint =
    activeTab === "usage"
      ? "←/→ Tab · r Refresh · Esc Close"
      : activeTab === "stats"
        ? "←/→ Tab · t Range · Esc Close"
        : activeTab === "config"
          ? "←/→ Tab · Enter Toggle · Esc Close"
          : "←/→ Tab · Esc Close";

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder
        ? { borderStyle: "round" as const, borderColor: "gray" }
        : {})}
      paddingX={1}
      paddingY={0}
      overflow="hidden"
    >
      <Box
        flexDirection="row"
        justifyContent="space-between"
        gap={2}
        flexShrink={0}
        overflow="hidden"
      >
        <Box flexDirection="row" flexShrink={0}>
          {SETTINGS_TABS.map((tab, idx) => {
            const isActive = tab === activeTab;
            return (
              <React.Fragment key={tab}>
                {idx > 0 ? <Text dimColor> | </Text> : null}
                <Text
                  bold={isActive}
                                    underline={isActive}
                  dimColor={!isActive}
                >
                  {TAB_LABELS[tab]}
                </Text>
              </React.Fragment>
            );
          })}
        </Box>
        <Box flexShrink={1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {rightHeaderHint}
          </Text>
        </Box>
      </Box>

      {layout.contentBudget === 0 ? null : (
        <Box
          flexDirection="column"
          marginTop={layout.showSpacer ? 1 : 0}
          overflow="hidden"
        >
          {activeTab === "status" ? (
            <StatusTabView
              session={session}
              overrideTitle={overrideTitle}
              workspaceRoot={workspaceRoot}
              appVersion={appVersion}
              agyVersion={agyVersion}
              agentInfo={agentInfo}
              accountTier={accountTier}
              remoteStatus={remoteStatus}
              contentBudget={layout.contentBudget}
            />
          ) : activeTab === "config" ? (
            <ConfigTabView
              rows={config.rows}
              selectedIndex={config.selectedIndex}
              windowStart={config.windowStart}
              searchQuery={config.searchQuery}
              searchFocused={config.searchFocused}
              editingAutoCompact={config.editingAutoCompact}
              editBuffer={config.editBuffer}
              editError={config.editError}
              contentBudget={layout.contentBudget}
              listLayout={config.listLayout}
            />
          ) : activeTab === "usage" ? (
            <UsageTabView
              session={session ?? EMPTY_USAGE_SESSION}
              accountTier={accountTier}
              quotaState={quotaState}
              launchAutoCompact={launchAutoCompact}
              contentBudget={layout.contentBudget}
              innerColumns={safeColumns - 2 - (layout.showBorder ? 2 : 0)}
            />
          ) : (
            <StatsTabView
              statsTurns={statsTurns}
              summary={summary}
              statsRange={statsRange}
              safeColumns={safeColumns}
              showBorder={layout.showBorder}
              contentBudget={layout.contentBudget}
            />
          )}
        </Box>
      )}

      {layout.showFooter ? (
        <Box marginTop={1} overflow="hidden">
          <Text dimColor wrap="truncate">
            {activeTab === "config"
              ? "↑/↓ Select · Enter/Space Toggle · / Search · Esc Clear/Close"
              : activeTab === "usage"
                ? "r Refresh quota · ←/→ Switch tab · Esc Close"
                : activeTab === "stats"
                  ? "t Cycle range (All time / 7d / 30d) · ←/→ Switch tab · Esc Close"
                  : "←/→ Switch tab · Esc Close"}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

