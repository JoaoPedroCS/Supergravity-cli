import { Box, Text } from "ink";
import React from "react";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { AvailableCommand } from "../types/acp.js";
import { ActivityDock } from "./ActivityDock.js";
import { ErrorBanner, NoSessionBanner, noSessionBannerRows } from "./ErrorBanner.js";
import { type FooterProps, Footer } from "./Footer.js";
import { formatWorkspaceFolderName } from "./Header.js";
import { QueuedPrompts } from "./QueuedPrompts.js";
import { ThemeProvider } from "./theme.js";
import { Welcome } from "./Welcome.js";
import { WelcomeSetup } from "./WelcomeSetup.js";
import { useAppActions } from "./app/app-context.js";
import { ChatTranscriptArea } from "./app/ChatTranscriptArea.js";
import { MainPrompt } from "./app/MainPrompt.js";
import type { OpenedOverlay } from "./app/overlay.js";
import { OverlayHost } from "./app/OverlayHost.js";
import { useActiveSessionUsage, useOrchestratorFooterStatus } from "./app/use-store-snapshots.js";
import { type AppControllerState, loadAskQuestionPicker, loadPermissionModal } from "./app/use-app-controller.js";
import { promptRestRows } from "./app/use-layout-budget.js";

const LazyAskQuestionPicker = React.lazy(loadAskQuestionPicker);
const LazyPermissionModal = React.lazy(loadPermissionModal);
const EMPTY_COMMANDS: AvailableCommand[] = [];

const SessionFooter = React.memo(function SessionFooter({
  orchestratorConfig,
  ...props
}: Omit<FooterProps, "contextUsage" | "orchestratorStatus"> & {
  orchestratorConfig: OrchestratorConfig | undefined;
}): React.JSX.Element {
  const { store, client } = useAppActions();
  const usage = useActiveSessionUsage(store);
  const orchestratorStatus = useOrchestratorFooterStatus(store, client.orchestrator, orchestratorConfig);
  return <Footer {...props} contextUsage={usage?.contextUsage ?? null} orchestratorStatus={orchestratorStatus} />;
});

export interface AppViewProps {
  readonly sessionSlice: AppControllerState["sessionSlice"];
  readonly chromeSlice: AppControllerState["chromeSlice"];
  readonly layoutSlice: AppControllerState["layoutSlice"];
  readonly overlaySlice: AppControllerState["overlaySlice"];
  readonly promptSlice: AppControllerState["promptSlice"];
}

export function AppView({
  sessionSlice,
  chromeSlice,
  layoutSlice,
  overlaySlice,
  promptSlice,
}: AppViewProps): React.JSX.Element {
  const ctx = useAppActions();
  const {
    chrome,
    agentMeta,
    activity,
    sessionFolder,
    activeAccentColor,
    activeTitle,
    activeMascotState,
    persistedSessions,
    orchestratorPair,
    hasMessages,
    isTurnRunning,
    hasActiveBackgroundTasks,
    activeTurnId,
    pendingPermission,
    permissionDetailLines,
    pendingAskQuestion,
    pendingAskQuestions,
  } = sessionSlice;
  const {
    localConfig,
    activeAutoCompact,
    quotaState,
    remoteStatus,
    newSessionDefaults,
    themeModelId,
    themeEffort,
    themeBackground,
    themeColorblind,
    effortBorderLabel,
    headerScrollsWithChat,
    headerElement,
    backgroundAttention,
    banner,
    bannerHeight,
    footerNotice,
  } = chromeSlice;
  const { columns, rows, sessionsRows, layout, queueRows, promptBoxRef } = layoutSlice;
  const { overlay, interaction, searchActive } = overlaySlice;
  const { sharedPromptProps, activeQueue, queuePaused, shellSessions, hasPromptDraft } = promptSlice;

  const exitNoticeLine = footerNotice ? (
    <Box flexShrink={0} paddingX={1}>
      <Text dimColor>{footerNotice}</Text>
    </Box>
  ) : null;

  const setup =
    interaction.showSetup && overlay?.kind === "setup" ? (
      <WelcomeSetup
        key={`setup:${overlay.instanceId}`}
        columns={columns}
        rows={rows}
        config={localConfig}
        modelId={themeModelId}
        detectedBackground={ctx.detectedBackground}
        firstLaunch={overlay.firstLaunch}
        notice={footerNotice}
        onFinish={(patch) => {
          ctx.closeOverlayKeepBanner();
          if (patch) ctx.overlayHandlers.onUpdateConfig(patch);
        }}
      />
    ) : null;

  const renderOverlay = (open: OpenedOverlay): React.JSX.Element | null =>
    open.kind === "setup" ? null : (
      <OverlayHost
        imagesSupported={ctx.imagesSupported}
        editDraft={ctx.editDraft}
        overlay={open}
        session={chrome}
        store={ctx.store}
        client={ctx.client}
        workspaceRoot={ctx.workspaceRoot}
        launchFolder={ctx.launchFolder}
        columns={columns}
        sessionsRows={sessionsRows}
        mascotState={activeMascotState}
        mouseEnabled={ctx.mouseEnabled}
        overlayBudgetRows={layout.overlayBudgetRows}
        hasMessages={hasMessages}
        localConfig={localConfig}
        overrideTitle={activeTitle}
        persistedSessions={persistedSessions}
        onRemovePersistedSession={ctx.onRemovePersistedSession}
        accentColor={activeAccentColor}
        launchAutoCompact={activeAutoCompact}
        quotaState={quotaState}
        remoteControl={ctx.remoteControl}
        remoteStatus={remoteStatus}
        newSessionDefaults={newSessionDefaults}
        statsStore={ctx.statsStore}
        appVersion={ctx.appVersion}
        agyVersion={ctx.agyVersion}
        agentInfo={agentMeta.agentInfo}
        accountTier={agentMeta.accountTier}
        localHistoryStore={ctx.localHistoryStore}
        checkpointService={ctx.checkpointService}
        onRestoreNotice={ctx.showStatusNotice}
        agentsDraftBinding={ctx.agentsDraftBinding}
        agentsStashRef={ctx.agentsStashRef}
        appendText={(text) => ctx.promptInputRef.current?.appendText?.(text) ?? false}
        handlers={ctx.overlayHandlers}
      />
    );

  if (interaction.showSessions && interaction.renderOverlay !== null) {
    return (
      <ThemeProvider
        modelId={themeModelId}
        effort={themeEffort}
        background={themeBackground}
        colorblind={themeColorblind}
      >
        <Box flexDirection="column" width={columns} height={rows}>
          {banner ? <ErrorBanner banner={banner} columns={columns} /> : null}
          {renderOverlay(interaction.renderOverlay)}
          {exitNoticeLine}
        </Box>
      </ThemeProvider>
    );
  }

  if (!chrome) {
    return (
      <ThemeProvider modelId="" effort={undefined} background={themeBackground} colorblind={themeColorblind}>
        <Box flexDirection="column" width={columns} height={rows}>
          {setup}
          <Box flexDirection="column" display={interaction.showSetup ? "none" : "flex"}>
            {banner ? <ErrorBanner banner={banner} columns={columns} fixedHeight={false} /> : null}
            <NoSessionBanner />
            {interaction.renderOverlay !== null ? renderOverlay(interaction.renderOverlay) : null}
            <MainPrompt
              shared={sharedPromptProps}
              disabled={!interaction.promptActive}
              readCanHandleInput={ctx.readCanHandlePromptInput}
              isTurnRunning={false}
              availableCommands={EMPTY_COMMANDS}
              onEscape={ctx.handlePromptEscape}
              onEscapeIdle={ctx.handlePromptEscapeIdle}
              maxRows={Math.max(
                promptRestRows(localConfig.chrome),
                rows - bannerHeight - noSessionBannerRows(columns) - (footerNotice ? 1 : 0),
              )}
            />
            {exitNoticeLine}
          </Box>
        </Box>
      </ThemeProvider>
    );
  }

  const welcomeSlot = (
    <Welcome
      modelId={chrome.modelId}
      modelName={chrome.availableModels.find((m) => m.modelId === chrome.modelId)?.name}
      effort={chrome.thoughtLevel}
      availableModels={chrome.availableModels}
      {...(orchestratorPair ? { orchestratorPair } : {})}
      workspaceName={formatWorkspaceFolderName(chrome.cwd)}
      columns={columns}
      budgetHeight={Math.max(0, layout.contentRows - layout.dockMaxRows)}
      mascotState={activeMascotState}
      showMascot={true}
      mouseEnabled={ctx.mouseEnabled}
      showModelLine={layout.headerMode === "line" || layout.headerMode === "hidden"}
    />
  );

  const middleSlot = (
    <>
      {interaction.renderOverlay !== null ? (
        renderOverlay(interaction.renderOverlay)
      ) : interaction.renderPermission && pendingPermission !== null ? (
        <React.Suspense fallback={null}>
          <LazyPermissionModal
            permission={pendingPermission}
            detailLines={permissionDetailLines}
            maxDetailRows={layout.permissionDetailRows}
            form={layout.permissionForm}
            columns={columns}
            rows={rows}
            hasPromptDraft={hasPromptDraft}
            onSelect={ctx.handleSelectPermission}
            onCancel={ctx.handleCancelPermission}
          />
        </React.Suspense>
      ) : interaction.renderAskQuestion && pendingAskQuestion !== null ? (
        <React.Suspense fallback={null}>
          <LazyAskQuestionPicker
            ref={ctx.askQuestionRef}
            key={`ask-${chrome.sessionId}`}
            questionId={pendingAskQuestion.id}
            questions={pendingAskQuestion.questions}
            maxHeightRows={layout.overlayBudgetRows}
            columns={columns}
            onSubmit={(answerText, questionId) =>
              ctx.handleSubmitAskQuestion(answerText, chrome.sessionId, questionId ?? pendingAskQuestion.id)
            }
            onDismiss={(questionId) =>
              ctx.handleDismissAskQuestion(chrome.sessionId, questionId ?? pendingAskQuestion.id)
            }
          />
        </React.Suspense>
      ) : null}

      {activity ? (
        <ActivityDock
          session={activity}
          liveBuilders={activity.liveBuilders}
          maxRows={layout.dockMaxRows - queueRows}
          {...(activeAccentColor ? { accentColor: activeAccentColor } : {})}
        />
      ) : null}

      <QueuedPrompts
        prompts={activeQueue}
        paused={queuePaused}
        maxRows={queueRows}
        focused={interaction.queueActive}
        readCanHandleInput={ctx.readCanHandleQueueInput}
        readLiveQueue={ctx.readLiveActiveQueue}
        onKeyConsumed={ctx.markQueueKeyConsumed}
        onEdit={ctx.onQueueEdit}
        onRemove={ctx.onQueueRemove}
        onMove={ctx.onQueueMove}
        onTogglePause={ctx.onQueueTogglePause}
        onForceSend={ctx.onQueueForceSend}
        onClear={ctx.onQueueClear}
        onBlur={ctx.onBlurQueue}
      />
    </>
  );

  const promptSlot = (
    <MainPrompt
      shared={sharedPromptProps}
      disabled={!interaction.promptActive}
      readCanHandleInput={ctx.readCanHandlePromptInput}
      readIsTurnRunning={ctx.readIsTurnRunning}
      consumePriorKey={ctx.consumeSearchKey}
      onShellActiveChange={ctx.handleShellActiveChange}
      chordController={ctx.chordController}
      isTurnRunning={isTurnRunning}
      availableCommands={chrome.availableCommands}
      accentColor={activeAccentColor}
      {...(effortBorderLabel ? { borderLabel: effortBorderLabel } : {})}
      maxRows={layout.promptMaxRows}
      onForceSend={ctx.onForceSend}
      onSubmitEmpty={ctx.onSubmitEmpty}
      onRecallQueued={ctx.onRecallQueued}
      onFocusQueue={ctx.onFocusQueue}
      onSwitchSession={ctx.onSwitchSession}
      onCycleMode={ctx.onCycleMode}
      chordKeys={interaction.chordEnabled}
      turnKey={activeTurnId}
      onNotice={ctx.showStatusNotice}
      shellSessions={shellSessions}
      onRunCommand={ctx.handleRunLocalCommand}
      onEscape={ctx.handlePromptEscape}
      onEscapeIdle={ctx.handlePromptEscapeIdle}
    />
  );

  return (
    <ThemeProvider
      modelId={themeModelId}
      effort={themeEffort}
      background={themeBackground}
      colorblind={themeColorblind}
    >
      <Box flexDirection="column" width={columns} height={rows}>
        {setup}
        {interaction.showTooSmall ? (
          <Box flexGrow={1} paddingX={1}>
            <Text wrap="truncate">
              {pendingPermission !== null ? "Terminal too small · an approval is pending" : "Terminal too small"}
            </Text>
          </Box>
        ) : null}
        <Box
          display={interaction.showSetup || interaction.showTooSmall ? "none" : "flex"}
          flexDirection="column"
          flexGrow={1}
          overflow="hidden"
        >
          {headerScrollsWithChat ? null : headerElement}

          {banner ? <ErrorBanner banner={banner} columns={columns} oneLine={layout.bannerForm === "line"} /> : null}

          <ChatTranscriptArea
            sessionFolder={sessionFolder}
            hasMessages={hasMessages}
            hideTrailingChoices={pendingAskQuestions !== null}
            headerNode={headerScrollsWithChat ? headerElement : undefined}
            scrollKeysActive={interaction.scrollKeysActive}
            mouseScrollActive={interaction.mouseScrollActive}
            searchActive={searchActive}
            transcriptShortcutsActive={interaction.transcriptShortcutsActive}
            fileIcons={localConfig.fileIcons}
            chatDetail={localConfig.chatDetail}
            columns={columns}
            promptBoxRef={promptBoxRef}
            welcomeSlot={welcomeSlot}
            middleSlot={middleSlot}
            promptSlot={promptSlot}
          />
        </Box>

        {interaction.showSetup ? null : (
          <SessionFooter
            modeId={chrome.modeId}
            availableModes={chrome.availableModes}
            modelId={chrome.modelId}
            notice={footerNotice}
            isTurnRunning={isTurnRunning}
            hasActiveBackgroundTasks={hasActiveBackgroundTasks}
            quotaState={quotaState}
            remoteActive={remoteStatus?.state === "active"}
            backgroundAttention={backgroundAttention}
            orchestratorConfig={localConfig.orchestrator}
            launchAutoCompact={activeAutoCompact}
            columns={columns}
          />
        )}
      </Box>
    </ThemeProvider>
  );
}
