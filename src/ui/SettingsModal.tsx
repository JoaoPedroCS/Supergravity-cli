import { useShowHints } from "./hint-preference.js";
import type { RemoteControl, RemoteControlStatus } from "../acp/remote-control.js";
import React, { useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AccountTier, AgentInfo } from "../acp/agent-info.js";
import type { QuotaViewState } from "../acp/quota.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import { resolveOrchestratorConfig, type LocalConfig, type LocalConfigPatch } from "../store/local-config.js";
import { summarizeStats, type LocalStatsStore, type StatsRange, type TurnStatRecord } from "../store/local-stats.js";
import type { SessionState } from "../types/acp.js";
import { useStatsTurns } from "./app/use-store-snapshots.js";
import { describeOrchestratorLink } from "./orchestrator-display.js";
import { KeyHints, type KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { cellWidth, useTerminalColumns } from "./text-layout.js";
import { useTheme } from "./theme.js";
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
  /** Shown as the folder when no session is active. */
  launchFolder: string;
  appVersion?: string;
  agyVersion?: string;
  agentInfo?: AgentInfo | null;
  accountTier?: AccountTier | null;
  localConfig: LocalConfig;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  remoteControl?: RemoteControl | undefined;
  remoteStatus?: RemoteControlStatus | null;
  statsTurns?: readonly TurnStatRecord[];
  statsStore?: LocalStatsStore | undefined;
  maxHeightRows?: number;
  columns?: number;
  onUpdateConfig: (patch: LocalConfigPatch) => void;
  onOpenSetup?: () => void;
  onOpenDefaultModelPicker?: () => void;
  onRefreshQuota: () => void;
  onClose: () => void;
}

const REMOTE_REFRESH_MS = 30_000;

export const SETTINGS_TABS: readonly SettingsTab[] = ["status", "config", "usage", "stats"];

const TAB_LABELS: Record<SettingsTab, string> = {
  status: "Status",
  config: "Config",
  usage: "Usage",
  stats: "Stats",
};

const STATS_RANGES: readonly StatsRange[] = ["all", "7d", "30d"];

function StatsTabContainer({
  statsTurns,
  statsStore,
  statsRange,
  safeColumns,
  showBorder,
  contentBudget,
}: {
  statsTurns?: readonly TurnStatRecord[];
  statsStore?: LocalStatsStore;
  statsRange: StatsRange;
  safeColumns: number;
  showBorder: boolean;
  contentBudget: number | null;
}): React.JSX.Element {
  const storeTurns = useStatsTurns(statsTurns ? undefined : statsStore);
  const effectiveStatsTurns = statsTurns ?? storeTurns;
  const summary = useMemo(() => summarizeStats(effectiveStatsTurns, statsRange), [effectiveStatsTurns, statsRange]);
  return (
    <StatsTabView
      statsTurns={effectiveStatsTurns}
      summary={summary}
      statsRange={statsRange}
      safeColumns={safeColumns}
      showBorder={showBorder}
      contentBudget={contentBudget}
    />
  );
}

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
  launchFolder,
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
  statsStore,
  maxHeightRows,
  columns,
  onUpdateConfig,
  onOpenSetup,
  onOpenDefaultModelPicker,
  onRefreshQuota,
  onClose,
}: SettingsModalProps): React.JSX.Element {
  const { accent, semantic } = useTheme();
  const safeColumns = useTerminalColumns(columns);

  const showHints = useShowHints();
  const layout = resolveOuterLayout(maxHeightRows, showHints);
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
    onUpdateConfig,
    ...(onOpenSetup ? { onOpenSetup } : {}),
    ...(onOpenDefaultModelPicker ? { onOpenDefaultModelPicker } : {}),
    onClose,
    isActive: activeTab === "config",
  });

  const switchTab = (delta: -1 | 1): void => {
    setActiveTab((prevTab) => {
      const currentIdx = SETTINGS_TABS.indexOf(prevTab);
      const nextIdx = (currentIdx + delta + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      return SETTINGS_TABS[nextIdx]!;
    });
    config.reset();
  };

  useInput((input, key) => {
    // Config tab: inline editor, search and row navigation own the keyboard, Tab included.
    if (activeTab === "config") {
      config.handleInput(input, key, { switchTab, onClose });
      return;
    }
    if (key.tab) {
      switchTab(key.shift ? -1 : 1);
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

    if (activeTab === "usage" && !key.ctrl && !key.meta && (input === "r" || input === "R")) {
      onRefreshQuota();
      return;
    }

    if (activeTab === "stats" && !key.ctrl && !key.meta && (input === "t" || input === "T")) {
      setStatsRange((prev) => {
        const idx = STATS_RANGES.indexOf(prev);
        return STATS_RANGES[(idx + 1) % STATS_RANGES.length]!;
      });
    }
  });

  const refreshQuotaHint = { keys: "r", action: "refresh quota" };
  const tabHints: readonly KeyHint[] =
    activeTab === "config"
      ? [
          { keys: KEYS.upDown, action: "select" },
          { keys: KEYS.enter, action: "toggle" },
          { keys: KEYS.slash, action: "search" },
          { keys: KEYS.tab, action: "switch tab" },
          { keys: KEYS.esc, action: "clear/close" },
        ]
      : activeTab === "usage"
        ? [refreshQuotaHint, { keys: KEYS.tab, action: "switch tab" }, { keys: KEYS.esc, action: "close" }]
        : activeTab === "stats"
          ? [
              { keys: "t", action: "cycle range" },
              { keys: KEYS.tab, action: "switch tab" },
              { keys: KEYS.esc, action: "close" },
            ]
          : [
              { keys: KEYS.tab, action: "switch tab" },
              { keys: KEYS.esc, action: "close" },
            ];

  const showRetry = activeTab === "usage" && quotaState?.enabled && quotaState.error && quotaState.error !== "too_old";
  const dividerWidth = Math.max(1, safeColumns - 2 - (layout.showBorder ? 2 : 0));
  const tabsBarWidth = SETTINGS_TABS.reduce((acc, tab, idx) => acc + (idx > 0 ? 2 : 0) + cellWidth(TAB_LABELS[tab]), 0);
  const inlineHintWidth = Math.max(0, dividerWidth - tabsBarWidth - 2);

  return (
    <Box
      flexShrink={0}
      flexDirection="column"
      {...(layout.showBorder ? { borderStyle: "round" as const, borderColor: semantic.borderSubtle } : {})}
      paddingX={1}
      paddingY={0}
      overflow="hidden"
    >
      <Box flexDirection="row" justifyContent="space-between" gap={2} flexShrink={0} overflow="hidden">
        <Box flexDirection="row" flexShrink={0}>
          {SETTINGS_TABS.map((tab, idx) => {
            const isActive = tab === activeTab;
            return (
              <React.Fragment key={tab}>
                {idx > 0 ? (
                  <Text color={semantic.textFaint} dimColor={!semantic.textFaint}>
                    {"  "}
                  </Text>
                ) : null}
                <Text
                  bold={isActive}
                  underline={isActive}
                  color={isActive ? accent : semantic.textMuted}
                  dimColor={!isActive && !semantic.textMuted}
                >
                  {TAB_LABELS[tab]}
                </Text>
              </React.Fragment>
            );
          })}
        </Box>
        {layout.showFooter || (!showHints && !showRetry) ? null : (
          <Box flexShrink={0} overflow="hidden">
            <KeyHints hints={showHints ? tabHints : [refreshQuotaHint]} maxWidth={inlineHintWidth} />
          </Box>
        )}
      </Box>

      {layout.contentBudget !== 0 && layout.showSpacer ? (
        <Text color={semantic.borderSubtle} dimColor={!semantic.borderSubtle} wrap="truncate">
          {"─".repeat(dividerWidth)}
        </Text>
      ) : null}

      {layout.contentBudget === 0 ? null : (
        <Box flexDirection="column" overflow="hidden">
          {activeTab === "status" ? (
            <StatusTabView
              session={session}
              overrideTitle={overrideTitle}
              launchFolder={launchFolder}
              appVersion={appVersion}
              agyVersion={agyVersion}
              agentInfo={agentInfo}
              accountTier={accountTier}
              remoteStatus={remoteStatus}
              orchestratorText={describeOrchestratorLink(session, resolveOrchestratorConfig(localConfig).enabled)}
              contentBudget={layout.contentBudget}
            />
          ) : activeTab === "config" ? (
            <ConfigTabView
              innerColumns={dividerWidth}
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
            <StatsTabContainer
              statsTurns={statsTurns}
              statsStore={statsStore}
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
          <KeyHints hints={tabHints} maxWidth={dividerWidth} />
        </Box>
      ) : null}
    </Box>
  );
}
