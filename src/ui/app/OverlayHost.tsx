import { completedBreakdown, formatContextBreakdown } from "../../store/context-breakdown.js";
import { isSessionBusy } from "../../store/session-transitions.js";
import { isAdvertisedCommand } from "../slash-commands.js";
import React from "react";
import { useSafeInput } from "../input-adapter.js";
import { LOGOUT_UNSUPPORTED_MESSAGE } from "../../acp/agent-info.js";
import type { AccountTier, AgentInfo } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../../domain/ids.js";
import type { CheckpointService } from "../../git/checkpoints.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import { type LocalConfig, type LocalConfigPatch, resolveOrchestratorConfig } from "../../store/local-config.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { PersistedOpenSession } from "../../store/local-open-sessions.js";
import type { LocalStatsStore } from "../../store/local-stats.js";
import type { SessionStore } from "../../store/session-store.js";
import type { MascotState, PromptImage } from "../../types/acp.js";
import type { AcpClientLike } from "../App.js";
import type { CustomOrchestratorSelection } from "../CustomOrchestratorView.js";
import type { CopyTarget } from "../copy-targets.js";
import { buildDefaultsTemplateSession, type NewSessionDefaults } from "../new-session.js";
import type { DraftBinding, DraftSnapshot } from "../prompt-editing.js";
import type { SessionAccentColor } from "../session-colors.js";
import type { HelpItem, ParsedSlashCommand } from "../slash-commands.js";
import type { ToolViewTarget } from "../tool-call-view.js";
import type { EditDraft } from "../use-external-editor.js";
import type { OpenedOverlay } from "./overlay.js";
import { noteRender } from "./render-observer.js";
import { type ActiveSessionChrome, useActiveSessionTranscript, useActiveSessionUsage } from "./use-store-snapshots.js";

const LazyHelpOverlay = React.lazy(() =>
  import("../HelpOverlay.js").then(({ HelpOverlay }) => ({ default: HelpOverlay })),
);
const LazyConfigPicker = React.lazy(() =>
  import("../ConfigPicker.js").then(({ ConfigPicker }) => ({
    default: ConfigPicker,
  })),
);
const LazyToolCallViewer = React.lazy(() =>
  import("../ToolCallViewer.js").then(({ ToolCallViewer }) => ({
    default: ToolCallViewer,
  })),
);
const LazyDiffOverlay = React.lazy(() =>
  import("../DiffOverlay.js").then(({ DiffOverlay }) => ({
    default: DiffOverlay,
  })),
);
const LazyRestoreOverlay = React.lazy(() =>
  import("../RestoreOverlay.js").then(({ RestoreOverlay }) => ({
    default: RestoreOverlay,
  })),
);
const LazyContextPanel = React.lazy(() =>
  import("../ContextPanel.js").then(({ ContextPanel }) => ({
    default: ContextPanel,
  })),
);
const LazyCopyPicker = React.lazy(() =>
  import("../CopyPicker.js").then(({ CopyPicker }) => ({
    default: CopyPicker,
  })),
);
const LazyEffortPicker = React.lazy(() =>
  import("../EffortPicker.js").then(({ EffortPicker }) => ({
    default: EffortPicker,
  })),
);
const LazyConfirmPrompt = React.lazy(() =>
  import("../ConfirmPrompt.js").then(({ ConfirmPrompt }) => ({
    default: ConfirmPrompt,
  })),
);
const LazyModelPicker = React.lazy(() =>
  import("../ModelPicker.js").then(({ ModelPicker }) => ({
    default: ModelPicker,
  })),
);
const LazySettingsModal = React.lazy(() =>
  import("../SettingsModal.js").then(({ SettingsModal }) => ({
    default: SettingsModal,
  })),
);
const LazySessionsOverlay = React.lazy(() =>
  import("./SessionsOverlay.js").then(({ SessionsOverlay }) => ({
    default: SessionsOverlay,
  })),
);

export interface OverlayHandlers {
  isCurrentOverlay?: (id: number) => boolean;
  onSubmitPrompt?: (text: string) => void;
  onClose: () => void;
  onSelectModelAndEffort: (modelId: string, effort?: string) => void | Promise<void>;
  onSelectCustomOrchestrator: (selection: CustomOrchestratorSelection, options: { saveAsDefault: boolean }) => void;
  onOpenSetup: () => void;
  onOpenDefaultModelPicker: () => void;
  onSelectDefaultModel: (modelId: string, effort?: string) => void;
  onSelectDefaultCustomOrchestrator: (
    selection: CustomOrchestratorSelection,
    options: { saveAsDefault: boolean },
  ) => void;
  onSelectNewSessionCustomOrchestrator: (
    selection: CustomOrchestratorSelection,
    options: { saveAsDefault: boolean },
  ) => void;
  onCloseDefaultModelPicker: () => void;
  onSelectConfig: (configId: string, value: string) => void;
  onSelectColor: (color: SessionAccentColor | "default") => void;
  onSelectEffort: (level: string, options: { saveAsDefault: boolean }) => void;
  onUpdateConfig: (patch: LocalConfigPatch) => void;
  onRefreshQuota: () => void;
  onError: (message: string) => void;
  onLogoutResult: (message: string) => void;
  onRestorePrompt: (sessionId: SessionId, text: string, images?: PromptImage[], snapshot?: DraftSnapshot) => void;
  onCopyTarget: (target: CopyTarget) => void;
  onConfirmInit: () => void;
  onConfirmRestart: () => void;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  onSelectHelpItem?: (item: HelpItem) => void;
  onHistoryRecorded?: () => void;
  onNavigateToolView: (target: ToolViewTarget) => void;
  onCopyToolView?: (target: ToolViewTarget) => void;
  onQuoteToolView?: (target: ToolViewTarget) => boolean;
}

export interface OverlayHostProps {
  overlay: Exclude<OpenedOverlay, { kind: "setup" }>;
  session: ActiveSessionChrome | null;
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  launchFolder: AbsolutePath;
  columns: number;
  sessionsRows: number;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  overlayBudgetRows: number;
  hasMessages: boolean;
  localConfig: LocalConfig;
  overrideTitle?: string | undefined;
  persistedSessions?: readonly PersistedOpenSession[];
  onRemovePersistedSession?: (sessionId: SessionId) => void;
  accentColor: SessionAccentColor | undefined;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  remoteControl?: RemoteControl | undefined;
  remoteStatus?: RemoteControlStatus | null;
  newSessionDefaults: NewSessionDefaults;
  statsStore?: LocalStatsStore | undefined;
  appVersion?: string | undefined;
  agyVersion?: string | undefined;
  agentInfo: AgentInfo | null;
  accountTier: AccountTier | null;
  localHistoryStore?: LocalHistoryStore | undefined;
  checkpointService?: CheckpointService | undefined;
  onRestoreNotice?: ((message: string) => void) | undefined;
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  agentsDraftBinding?: DraftBinding;
  agentsStashRef?: React.RefObject<DraftSnapshot | null>;
  appendText?: (text: string) => boolean;
  handlers: OverlayHandlers;
}

function OverlayHostContent({
  overlay,
  session,
  store,
  client,
  workspaceRoot,
  launchFolder,
  columns,
  sessionsRows,
  mascotState,
  mouseEnabled,
  overlayBudgetRows,
  hasMessages,
  localConfig,
  overrideTitle,
  persistedSessions,
  onRemovePersistedSession,
  accentColor,
  launchAutoCompact,
  quotaState,
  remoteControl,
  remoteStatus = null,
  newSessionDefaults,
  statsStore,
  appVersion,
  agyVersion,
  agentInfo,
  accountTier,
  localHistoryStore,
  checkpointService,
  onRestoreNotice,
  imagesSupported = false,
  editDraft,
  agentsDraftBinding,
  agentsStashRef,
  appendText,
  handlers,
}: OverlayHostProps): React.JSX.Element {
  noteRender("overlay");
  switch (overlay.kind) {
    case "sessions":
      return (
        <LazySessionsOverlay
          chrome={localConfig.chrome}
          sharedCheckoutWarning={localConfig.sharedCheckoutWarning}
          store={store}
          client={client}
          workspaceRoot={workspaceRoot}
          launchFolder={launchFolder}
          activeSessionId={session?.sessionId ?? null}
          mascotState={mascotState}
          mouseEnabled={mouseEnabled}
          columns={columns}
          rows={sessionsRows}
          focus={overlay.focus}
          resumeFilter={overlay.resumeFilter}
          startup={overlay.startup}
          isCurrent={() => handlers.isCurrentOverlay?.(overlay.instanceId) ?? true}
          onSubmitPrompt={handlers.onSubmitPrompt}
          agyVersion={agyVersion}
          accountTier={accountTier}
          quotaState={quotaState}
          {...(persistedSessions ? { persistedSessions } : {})}
          {...(onRemovePersistedSession ? { onRemovePersistedSession } : {})}
          newSessionDefaults={newSessionDefaults}
          orchestratorConfig={resolveOrchestratorConfig(localConfig)}
          onSelectCustomOrchestrator={handlers.onSelectNewSessionCustomOrchestrator}
          onClose={handlers.onClose}
          onError={handlers.onError}
          onRestorePrompt={handlers.onRestorePrompt}
          imagesSupported={imagesSupported}
          {...(editDraft ? { editDraft } : {})}
          {...(agentsDraftBinding ? { draftBinding: agentsDraftBinding } : {})}
          {...(agentsStashRef ? { stashRef: agentsStashRef } : {})}
          {...(handlers.onSessionlessSlash ? { onSessionlessSlash: handlers.onSessionlessSlash } : {})}
          localHistoryStore={localHistoryStore}
          onHistoryRecorded={handlers.onHistoryRecorded}
        />
      );
    case "picker": {
      if (!session) {
        return <></>;
      }
      if (overlay.picker === "thought_level") {
        return (
          <LazyEffortPicker
            session={session}
            savedDefaultEffort={localConfig.defaultEffort}
            statsStore={statsStore}
            agyVersion={agyVersion}
            maxHeightRows={overlayBudgetRows}
            columns={columns}
            onSelect={handlers.onSelectEffort}
            onClose={handlers.onClose}
          />
        );
      }
      if (overlay.picker === "model") {
        return (
          <LazyModelPicker
            session={session}
            hasHistory={hasMessages}
            orchestratorConfig={resolveOrchestratorConfig(localConfig)}
            maxHeightRows={overlayBudgetRows}
            columns={columns}
            onSelect={handlers.onSelectModelAndEffort}
            onSelectCustomOrchestrator={handlers.onSelectCustomOrchestrator}
            onClose={handlers.onClose}
          />
        );
      }
      return (
        <LazyConfigPicker
          kind={overlay.picker}
          session={session}
          currentColor={accentColor}
          maxHeightRows={overlayBudgetRows}
          onSelectConfig={handlers.onSelectConfig}
          onSelectColor={handlers.onSelectColor}
          onClose={handlers.onClose}
        />
      );
    }
    case "default_model_picker": {
      if (!session) {
        return <></>;
      }
      return (
        <LazyModelPicker
          session={buildDefaultsTemplateSession(session, newSessionDefaults)}
          hasHistory={false}
          title="Default model for new sessions"
          defaultOnly
          orchestratorConfig={resolveOrchestratorConfig(localConfig)}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onSelect={handlers.onSelectDefaultModel}
          onSelectCustomOrchestrator={handlers.onSelectDefaultCustomOrchestrator}
          onClose={handlers.onCloseDefaultModelPicker}
        />
      );
    }
    case "logout":
      return (
        <LazyConfirmPrompt
          instanceKey={overlay.instanceId}
          title="Log out of agy?"
          confirmLabel="Log out"
          onConfirm={() => {
            handlers.onClose();
            if (!client.logout) {
              handlers.onLogoutResult(LOGOUT_UNSUPPORTED_MESSAGE);
              return;
            }
            void client
              .logout()
              .then(handlers.onLogoutResult)
              .catch((error: unknown) =>
                handlers.onLogoutResult(error instanceof Error ? error.message : String(error)),
              );
          }}
          onCancel={handlers.onClose}
        />
      );
    case "init_confirm":
      return (
        <LazyConfirmPrompt
          instanceKey={overlay.instanceId}
          title="AGENTS.md already exists. Update it with /init?"
          confirmLabel="Update"
          onConfirm={handlers.onConfirmInit}
          onCancel={handlers.onClose}
        />
      );
    case "restart_confirm": {
      const turnLabel =
        overlay.activeTurnCount === 1
          ? "1 turn is still running"
          : `${overlay.activeTurnCount} turns are still running`;
      return (
        <LazyConfirmPrompt
          instanceKey={overlay.instanceId}
          title={`${turnLabel}. Interrupt and restart agy acp?`}
          confirmLabel="Restart"
          onConfirm={() => {
            handlers.onClose();
            handlers.onConfirmRestart();
          }}
          onCancel={handlers.onClose}
        />
      );
    }
    case "copy":
      return (
        <LazyCopyPicker
          instanceKey={overlay.instanceId}
          targets={overlay.targets}
          maxHeightRows={overlayBudgetRows}
          onSelect={handlers.onCopyTarget}
          onClose={handlers.onClose}
        />
      );
    case "context":
      if (!session) {
        return <></>;
      }
      return (
        <ContextPanelOverlay
          instanceKey={overlay.instanceId}
          onCommand={(command) => {
            const live = store.getActiveSession();
            if (!live || live.sessionId !== session.sessionId || isSessionBusy(live.status)) return;
            if (command === "compact" && !isAdvertisedCommand(command, live.availableCommands)) return;
            handlers.onSubmitPrompt?.("/" + command);
          }}
          store={store}
          session={session}
          launchAutoCompact={launchAutoCompact}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onClose={handlers.onClose}
        />
      );
    case "diff":
      return (
        <LazyDiffOverlay
          key={overlay.instanceId}
          instanceId={overlay.instanceId}
          session={store.getActiveSession()}
          baseRef={overlay.baseRef}
          isCurrent={() =>
            store.getActiveSessionId() === session?.sessionId &&
            (handlers.isCurrentOverlay?.(overlay.instanceId) ?? true)
          }
          onQuote={(text) => appendText?.(text) ?? false}
          folder={session?.cwd || launchFolder}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          onClose={handlers.onClose}
        />
      );
    case "restore":
      return (
        <LazyRestoreOverlay
          key={overlay.instanceId}
          instanceId={overlay.instanceId}
          enabled={localConfig.fileCheckpoints}
          checkpointService={checkpointService}
          folder={session?.cwd || launchFolder}
          sessionId={session?.sessionId ?? null}
          store={store}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          isCurrent={() =>
            store.getActiveSessionId() === (session?.sessionId ?? null) &&
            (handlers.isCurrentOverlay?.(overlay.instanceId) ?? true)
          }
          onComplete={onRestoreNotice}
          onClose={handlers.onClose}
        />
      );
    case "tool_view":
      return (
        <ToolViewOverlay
          store={store}
          target={overlay.target}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          fallbackWorkspaceRoot={session?.cwd || launchFolder}
          onClose={handlers.onClose}
          onNavigate={handlers.onNavigateToolView}
          {...(handlers.onCopyToolView ? { onCopy: handlers.onCopyToolView } : {})}
          {...(handlers.onQuoteToolView ? { onQuote: handlers.onQuoteToolView } : {})}
        />
      );
    case "help":
      return (
        <LazyHelpOverlay
          instanceKey={overlay.instanceId}
          availableCommands={session?.availableCommands ?? []}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          onClose={handlers.onClose}
          {...(handlers.onSelectHelpItem ? { onSelectItem: handlers.onSelectHelpItem } : {})}
        />
      );
    case "settings":
      return (
        <SettingsModalOverlay
          store={store}
          initialTab={overlay.tab}
          session={session}
          overrideTitle={overrideTitle}
          launchFolder={launchFolder}
          appVersion={appVersion}
          agyVersion={agyVersion}
          agentInfo={agentInfo}
          accountTier={accountTier}
          loggedOut={client.isLoggedOut?.() ?? false}
          localConfig={localConfig}
          launchAutoCompact={launchAutoCompact}
          quotaState={quotaState}
          remoteControl={remoteControl}
          remoteStatus={remoteStatus}
          statsStore={statsStore}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onUpdateConfig={handlers.onUpdateConfig}
          onOpenSetup={handlers.onOpenSetup}
          onOpenDefaultModelPicker={handlers.onOpenDefaultModelPicker}
          onRefreshQuota={handlers.onRefreshQuota}
          onClose={handlers.onClose}
        />
      );
  }
}

function ContextPanelOverlay({
  instanceKey,
  onCommand,
  store,
  session,
  launchAutoCompact,
  maxHeightRows,
  columns,
  onClose,
}: {
  store: SessionStore;
  session: ActiveSessionChrome;
  instanceKey: number;
  onCommand: (command: string) => void;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  maxHeightRows: number;
  columns: number;
  onClose: () => void;
}): React.JSX.Element {
  const transcript = useActiveSessionTranscript(store);
  const entries = transcript?.entries;
  const active = transcript?.activeTurn ?? null;
  const completed = React.useMemo(() => entries && completedBreakdown(entries, active?.id), [entries, active?.id]);
  const estimate = React.useMemo(
    () => (transcript ? formatContextBreakdown(transcript, completed) : undefined),
    [completed, transcript],
  );
  const usage = useActiveSessionUsage(store);
  const fullSession = React.useMemo(
    () => ({
      ...session,
      contextUsage: usage?.contextUsage ?? null,
      turnUsage: usage?.turnUsage ?? null,
      sessionUsage: usage?.sessionUsage,
    }),
    [session, usage],
  );
  return (
    <LazyContextPanel
      instanceKey={instanceKey}
      estimate={estimate}
      actions={
        isSessionBusy(session.status)
          ? {}
          : {
              fork: () => onCommand("fork"),
              clear: () => onCommand("clear"),
              ...(isAdvertisedCommand("compact", session.availableCommands)
                ? { compact: () => onCommand("compact") }
                : {}),
            }
      }
      session={fullSession}
      launchAutoCompact={launchAutoCompact}
      maxHeightRows={maxHeightRows}
      columns={columns}
      onClose={onClose}
    />
  );
}

function SettingsModalOverlay({
  store,
  session,
  ...rest
}: Omit<React.ComponentProps<typeof LazySettingsModal>, "session"> & {
  store: SessionStore;
  session: ActiveSessionChrome | null;
}): React.JSX.Element {
  const usage = useActiveSessionUsage(store);
  const fullSession = React.useMemo(
    () =>
      session
        ? {
            ...session,
            contextUsage: usage?.contextUsage ?? null,
            turnUsage: usage?.turnUsage ?? null,
            sessionUsage: usage?.sessionUsage,
          }
        : null,
    [session, usage],
  );
  return <LazySettingsModal {...rest} session={fullSession} />;
}

function ToolViewOverlay({
  store,
  target,
  columns,
  maxHeightRows,
  fallbackWorkspaceRoot,
  onClose,
  onNavigate,
  onCopy,
  onQuote,
}: {
  store: SessionStore;
  target: ToolViewTarget;
  columns: number;
  maxHeightRows: number;
  fallbackWorkspaceRoot: AbsolutePath;
  onClose: () => void;
  onNavigate: (target: ToolViewTarget) => void;
  onCopy?: (target: ToolViewTarget) => void;
  onQuote?: (target: ToolViewTarget) => boolean;
}): React.JSX.Element {
  const transcript = useActiveSessionTranscript(store, true);
  return (
    <LazyToolCallViewer
      session={transcript}
      target={target}
      columns={columns}
      maxHeightRows={maxHeightRows}
      workspaceRoot={transcript?.cwd || fallbackWorkspaceRoot}
      onClose={onClose}
      onNavigate={onNavigate}
      {...(onCopy ? { onCopy } : {})}
      {...(onQuote ? { onQuote } : {})}
    />
  );
}

export function SuspenseEscFallback({ onClose }: { onClose: () => void }): null {
  useSafeInput(
    (_input, key) => {
      if (key.escape) {
        onClose();
      }
    },
    { onPaste: "ignore" },
  );
  return null;
}

export const OverlayHost = React.memo(function OverlayHost(props: OverlayHostProps): React.JSX.Element {
  const onEscape =
    props.overlay.kind === "default_model_picker" ? props.handlers.onCloseDefaultModelPicker : props.handlers.onClose;
  const overlayKey = `${props.overlay.kind}:${props.overlay.instanceId}`;
  return (
    <React.Suspense fallback={<SuspenseEscFallback onClose={onEscape} />}>
      <OverlayHostContent key={overlayKey} {...props} />
    </React.Suspense>
  );
});
