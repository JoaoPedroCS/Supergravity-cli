import React from "react";
import type { EditDraft } from "../use-external-editor.js";
import type { ToolViewTarget } from "../tool-call-view.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import { useInput } from "ink";
import { LOGOUT_UNSUPPORTED_MESSAGE } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import { resolveOrchestratorConfig, type LocalConfig, type LocalConfigPatch } from "../../store/local-config.js";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { PersistedOpenSession } from "../../store/local-open-sessions.js";
import type { LocalStatsStore } from "../../store/local-stats.js";
import type { SessionStore } from "../../store/session-store.js";
import type { MascotState, PromptImage, SessionState } from "../../types/acp.js";
import type { AcpClientLike } from "../App.js";
import type { CopyTarget } from "../copy-targets.js";
import type { CustomOrchestratorSelection } from "../CustomOrchestratorView.js";
import type { SessionAccentColor } from "../session-colors.js";
import type { ParsedSlashCommand } from "../slash-commands.js";
import { buildDefaultsTemplateSession, type NewSessionDefaults } from "../new-session.js";
import type { Overlay } from "./overlay.js";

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
  /** Closes the open overlay and clears the banner error. */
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
  /** Close the logout confirm and show its outcome as the banner. */
  onLogoutResult: (message: string) => void;
  /** Put a draft back into the main prompt; `text` holds `[Image #N]` chips for `images`. */
  onRestorePrompt: (text: string, images?: PromptImage[]) => void;
  onCopyTarget: (target: CopyTarget) => void;
  onConfirmInit: () => void;
  onConfirmRestart: () => void;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  /** A prompt history entry was recorded (the Agents draft). */
  onHistoryRecorded?: () => void;
  /** `/view`: `[` / `]` moved to another call. */
  onNavigateToolView: (target: ToolViewTarget) => void;
}

export interface OverlayHostProps {
  overlay: Exclude<Overlay, { kind: "setup" }>;
  /** The active session; every overlay except `sessions` needs it. */
  session: SessionState | null;
  store: SessionStore;
  client: AcpClientLike;
  /** The project root. */
  workspaceRoot: string;
  /** Where new sessions open; also shown when no session is active. */
  launchFolder: string;
  columns: number;
  /** Rows given to the full-screen sessions overlay. */
  sessionsRows: number;
  mascotState: MascotState;
  mouseEnabled?: boolean;
  /** Rows available to pickers and panels above the prompt. */
  overlayBudgetRows: number;
  hasMessages: boolean;
  localConfig: LocalConfig;
  localMeta: SessionLocalMetaMap;
  persistedSessions?: readonly PersistedOpenSession[];
  onRemovePersistedSession?: (sessionId: string) => void;
  accentColor: SessionAccentColor | undefined;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  remoteControl?: RemoteControl | undefined;
  remoteStatus?: RemoteControlStatus | null;
  newSessionDefaults: NewSessionDefaults;
  statsStore?: LocalStatsStore | undefined;
  appVersion?: string | undefined;
  agyVersion?: string | undefined;
  localHistoryStore?: LocalHistoryStore | undefined;
  /** Whether a new session's first prompt may carry images (the Agents draft). */
  imagesSupported?: boolean;
  editDraft?: EditDraft;
  handlers: OverlayHandlers;
}

/** Renders the single open overlay; the caller decides it takes precedence over permission and ask-question modals. */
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
  localMeta,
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
  localHistoryStore,
  imagesSupported = false,
  editDraft,
  handlers,
}: OverlayHostProps): React.JSX.Element {
  switch (overlay.kind) {
    case "sessions":
      return (
        <LazySessionsOverlay
          chrome={localConfig.chrome}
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
          agyVersion={agyVersion}
          accountTier={store.getAccountTier()}
          quotaState={quotaState}
          localMeta={localMeta}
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
            key="thought_level"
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
            key="model"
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
          key={overlay.picker}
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
          key="default_model_picker"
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
          key="logout"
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
          key="init_confirm"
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
          key="restart_confirm"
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
          key="copy"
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
        <LazyContextPanel
          key="context"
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
          folder={session?.cwd || launchFolder}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          onClose={handlers.onClose}
        />
      );
    case "tool_view":
      return (
        <LazyToolCallViewer
          session={session}
          target={overlay.target}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          workspaceRoot={session?.cwd || launchFolder}
          onClose={handlers.onClose}
          onNavigate={handlers.onNavigateToolView}
        />
      );
    case "help":
      return (
        <LazyHelpOverlay
          key="help"
          availableCommands={session?.availableCommands ?? []}
          columns={columns}
          maxHeightRows={overlayBudgetRows}
          onClose={handlers.onClose}
        />
      );
    case "settings":
      return (
        <LazySettingsModal
          key="settings"
          initialTab={overlay.tab}
          session={session}
          overrideTitle={session ? localMeta[session.sessionId]?.title : undefined}
          launchFolder={launchFolder}
          appVersion={appVersion}
          agyVersion={agyVersion}
          agentInfo={store.getAgentInfo()}
          accountTier={store.getAccountTier()}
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

export function SuspenseEscFallback({ onClose }: { onClose: () => void }): null {
  useInput((_input, key) => {
    if (key.escape) {
      onClose();
    }
  });
  return null;
}

export const OverlayHost = React.memo(function OverlayHost(props: OverlayHostProps): React.JSX.Element {
  const onEscape =
    props.overlay.kind === "default_model_picker" ? props.handlers.onCloseDefaultModelPicker : props.handlers.onClose;
  return (
    <React.Suspense fallback={<SuspenseEscFallback onClose={onEscape} />}>
      <OverlayHostContent {...props} />
    </React.Suspense>
  );
});
