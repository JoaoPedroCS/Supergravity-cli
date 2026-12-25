import React from "react";
import { Box, Text } from "ink";
import type { AvailableCommand } from "../types/acp.js";
import { ActivityDock } from "./ActivityDock.js";
import { ChatStream } from "./ChatStream.js";
import { ErrorBanner, NoSessionBanner, noSessionBannerRows } from "./ErrorBanner.js";
import { Footer } from "./Footer.js";
import { formatWorkspaceFolderName } from "./Header.js";
import { QueuedPrompts } from "./QueuedPrompts.js";
import { ThemeProvider } from "./theme.js";
import { WelcomeSetup } from "./WelcomeSetup.js";
import { Welcome } from "./Welcome.js";
import { MainPrompt } from "./app/MainPrompt.js";
import type { Overlay } from "./app/overlay.js";
import { OverlayHost } from "./app/OverlayHost.js";
import { TranscriptSearchHost } from "./app/TranscriptSearchHost.js";
import { loadAskQuestionPicker, loadPermissionModal, type AppViewModel } from "./app/use-app-controller.js";
import { promptRestRows } from "./app/use-layout-budget.js";

const LazyAskQuestionPicker = React.lazy(loadAskQuestionPicker);
const LazyPermissionModal = React.lazy(loadPermissionModal);
const EMPTY_COMMANDS: AvailableCommand[] = [];

export function AppView({ vm }: { vm: AppViewModel }): React.JSX.Element {
  const {
    store,
    client,
    workspaceRoot,
    launchFolder,
    sessionFolder,
    mouseEnabled,
    columns,
    rows,
    activeSession,
    activeAccentColor,
    activeMascotState,
    banner,
    bannerHeight,
    footerNotice,
    overlay,
    interaction,
    overlayHandlers,
    sessionsRows,
    imagesSupported,
    editDraft,
    localConfig,
    localMeta,
    persistedSessions,
    onRemovePersistedSession,
    activeAutoCompact,
    quotaState,
    remoteControl,
    remoteStatus,
    newSessionDefaults,
    statsStore,
    appVersion,
    agyVersion,
    localHistoryStore,
    themeModelId,
    themeEffort,
    themeBackground,
    themeColorblind,
    orchestratorPair,
    effortBorderLabel,
    headerScrollsWithChat,
    headerElement,
    hasMessages,
    layout,
    queueRows,
    activeQueue,
    queuePaused,
    liveBuilders,
    orchestratorStatus,
    backgroundAttention,
    isTurnRunning,
    hasActiveBackgroundTasks,
    pendingPermission,
    permissionDetailLines,
    pendingAskQuestion,
    pendingAskQuestions,
    searching,
    transcript,
    promptInputRef,
    askQuestionRef,
    promptBoxRef,
    sharedPromptProps,
    actions,
    submission,
    localCommands,
    showStatusNotice,
    handleCopySelection,
    readCanHandlePromptInput,
    readIsTurnRunning,
    consumeSearchKey,
    handleShellActiveChange,
    chordController,
    handlePromptEscape,
    handleRunLocalCommand,
    handleSelectPermission,
    handleCancelPermission,
    handleSubmitAskQuestion,
    handleDismissAskQuestion,
  } = vm;

  const exitNoticeLine = footerNotice ? (
    <Box flexShrink={0} paddingX={1}>
      <Text dimColor>{footerNotice}</Text>
    </Box>
  ) : null;

  const setup =
    interaction.showSetup && overlay?.kind === "setup" ? (
      <WelcomeSetup
        columns={columns}
        rows={rows}
        config={localConfig}
        modelId={themeModelId}
        detectedBackground={vm.detectedBackground}
        firstLaunch={overlay.firstLaunch}
        notice={footerNotice}
        onFinish={(patch) => {
          vm.closeOverlayKeepBanner();
          if (patch) overlayHandlers.onUpdateConfig(patch);
        }}
      />
    ) : null;

  const renderOverlay = (open: Overlay): React.JSX.Element | null =>
    open.kind === "setup" ? null : (
      <OverlayHost
        imagesSupported={imagesSupported}
        editDraft={editDraft}
        overlay={open}
        session={activeSession}
        store={store}
        client={client}
        workspaceRoot={workspaceRoot}
        launchFolder={launchFolder}
        columns={columns}
        sessionsRows={sessionsRows}
        mascotState={activeMascotState}
        mouseEnabled={mouseEnabled}
        overlayBudgetRows={layout.overlayBudgetRows}
        hasMessages={hasMessages}
        localConfig={localConfig}
        localMeta={localMeta}
        persistedSessions={persistedSessions}
        onRemovePersistedSession={onRemovePersistedSession}
        accentColor={activeAccentColor}
        launchAutoCompact={activeAutoCompact}
        quotaState={quotaState}
        remoteControl={remoteControl}
        remoteStatus={remoteStatus}
        newSessionDefaults={newSessionDefaults}
        statsStore={statsStore}
        appVersion={appVersion}
        agyVersion={agyVersion}
        localHistoryStore={localHistoryStore}
        handlers={overlayHandlers}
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

  if (!activeSession) {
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
              readCanHandleInput={readCanHandlePromptInput}
              isTurnRunning={false}
              availableCommands={EMPTY_COMMANDS}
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

          {hasMessages ? (
            <ChatStream
              key={activeSession.sessionId}
              entries={activeSession.entries}
              activeTurn={activeSession.activeTurn}
              hideTrailingChoices={pendingAskQuestions !== null}
              headerNode={headerScrollsWithChat ? headerElement : undefined}
              scrollKeysActive={interaction.scrollKeysActive}
              mouseScrollActive={interaction.mouseScrollActive}
              workspaceRoot={sessionFolder}
              fileIcons={localConfig.fileIcons}
              chatDetail={localConfig.chatDetail}
              ref={transcript.stream}
              match={transcript.match}
              transcriptExpanded={transcript.expanded}
              expansionOverrides={transcript.overrides}
              columns={columns}
              onCopySelection={handleCopySelection}
            />
          ) : (
            <Welcome
              modelId={activeSession.modelId}
              modelName={activeSession.availableModels.find((m) => m.modelId === activeSession.modelId)?.name}
              effort={activeSession.thoughtLevel}
              availableModels={activeSession.availableModels}
              {...(orchestratorPair ? { orchestratorPair } : {})}
              workspaceName={formatWorkspaceFolderName(activeSession.cwd)}
              columns={columns}
              mascotState={activeMascotState}
              showMascot={true}
              mouseEnabled={mouseEnabled}
              showModelLine={layout.headerMode === "line" || layout.headerMode === "hidden"}
            />
          )}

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
                hasPromptDraft={promptInputRef.current?.hasDraft() ?? false}
                onSelect={handleSelectPermission}
                onCancel={handleCancelPermission}
              />
            </React.Suspense>
          ) : interaction.renderAskQuestion && pendingAskQuestion !== null ? (
            <React.Suspense fallback={null}>
              <LazyAskQuestionPicker
                ref={askQuestionRef}
                key={`ask-${activeSession.sessionId}`}
                questionId={pendingAskQuestion.id}
                questions={pendingAskQuestion.questions}
                maxHeightRows={layout.overlayBudgetRows}
                columns={columns}
                onSubmit={(answerText, questionId) =>
                  handleSubmitAskQuestion(answerText, activeSession.sessionId, questionId ?? pendingAskQuestion.id)
                }
                onDismiss={(questionId) =>
                  handleDismissAskQuestion(activeSession.sessionId, questionId ?? pendingAskQuestion.id)
                }
              />
            </React.Suspense>
          ) : null}

          <ActivityDock
            session={activeSession}
            liveBuilders={liveBuilders}
            maxRows={layout.dockMaxRows - queueRows}
            {...(activeAccentColor ? { accentColor: activeAccentColor } : {})}
          />

          <QueuedPrompts prompts={activeQueue} paused={queuePaused} maxRows={queueRows} />

          <TranscriptSearchHost
            controller={transcript}
            active={interaction.transcriptShortcutsActive}
            columns={columns}
          />
          <Box ref={promptBoxRef} display={searching ? "none" : "flex"} flexDirection="column" flexShrink={0}>
            <MainPrompt
              shared={sharedPromptProps}
              disabled={!interaction.promptActive}
              readCanHandleInput={readCanHandlePromptInput}
              readIsTurnRunning={readIsTurnRunning}
              consumePriorKey={consumeSearchKey}
              onShellActiveChange={handleShellActiveChange}
              chordController={chordController}
              isTurnRunning={isTurnRunning}
              availableCommands={activeSession.availableCommands}
              accentColor={activeAccentColor}
              {...(effortBorderLabel ? { borderLabel: effortBorderLabel } : {})}
              maxRows={layout.promptMaxRows}
              onForceSend={submission.handleForceSend}
              onSubmitEmpty={submission.handleSubmitEmpty}
              onRecallQueued={submission.handleRecallQueued}
              onCycleMode={actions.cycleMode}
              chordKeys={interaction.chordEnabled}
              turnKey={activeSession.activeTurn?.id ?? null}
              onNotice={showStatusNotice}
              shellSessions={localCommands.sessions}
              onRunCommand={handleRunLocalCommand}
              onEscape={handlePromptEscape}
            />
          </Box>
        </Box>

        {interaction.showSetup ? null : (
          <Footer
            modeId={activeSession.modeId}
            availableModes={activeSession.availableModes}
            contextUsage={activeSession.contextUsage}
            modelId={activeSession.modelId}
            notice={footerNotice}
            isTurnRunning={isTurnRunning}
            hasActiveBackgroundTasks={hasActiveBackgroundTasks}
            quotaState={quotaState}
            remoteActive={remoteStatus?.state === "active"}
            backgroundAttention={backgroundAttention}
            orchestratorStatus={orchestratorStatus}
            launchAutoCompact={activeAutoCompact}
            columns={columns}
          />
        )}
      </Box>
    </ThemeProvider>
  );
}
