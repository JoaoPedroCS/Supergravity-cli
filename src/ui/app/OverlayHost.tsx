import React from "react";
import { LOGOUT_UNSUPPORTED_MESSAGE } from "../../acp/agent-info.js";
import type { QuotaViewState } from "../../acp/quota.js";
import type { RemoteControl, RemoteControlStatus } from "../../acp/remote-control.js";
import type { EffortLevel } from "../../domain/models.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type {
  ChatDetail,
  FileIconMode,
  HeaderSize,
  LocalConfig,
} from "../../store/local-config.js";
import type { SessionLocalMetaMap } from "../../store/local-session-meta.js";
import type { TurnStatRecord } from "../../store/local-stats.js";
import type { SessionStore } from "../../store/session-store.js";
import type { MascotState, SessionState } from "../../types/acp.js";
import type { AcpClientLike } from "../App.js";
import { ConfigPicker } from "../ConfigPicker.js";
import { ContextPanel } from "../ContextPanel.js";
import { CopyPicker } from "../CopyPicker.js";
import type { CopyTarget } from "../copy-targets.js";
import { EffortPicker } from "../EffortPicker.js";
import { InitConfirm } from "../InitConfirm.js";
import { LogoutConfirm } from "../LogoutConfirm.js";
import { ModelPicker } from "../ModelPicker.js";
import type { SessionAccentColor } from "../session-colors.js";
import type { ParsedSlashCommand } from "../slash-commands.js";
import { SettingsModal } from "../SettingsModal.js";
import type { NewSessionDefaults } from "../new-session.js";
import type { SessionPreviewInfo } from "../SessionSwitcher.js";
import type { Overlay } from "./overlay.js";
import { SessionsOverlay } from "./SessionsOverlay.js";

export interface OverlayHandlers {
  /** Closes the open overlay and clears the banner error. */
  onClose: () => void;
  onSelectModelAndEffort: (modelId: string, effort?: string) => void | Promise<void>;
  onSelectConfig: (configId: string, value: string) => void;
  onSelectColor: (color: SessionAccentColor | "default") => void;
  onSelectEffort: (level: string, options: { saveAsDefault: boolean }) => void;
  onToggleQuota: (enabled: boolean) => void;
  onRefreshQuota: () => void;
  onChangeDefaultModel: (modelId: string | undefined) => void;
  onChangeDefaultMode: (modeId: string) => void;
  onChangeDefaultEffort: (effort: EffortLevel | undefined) => void;
  onChangeStickyHeader: (sticky: boolean) => void;
  onChangeHeaderSize?: (size: HeaderSize) => void;
  onChangeFileIcons: (mode: FileIconMode) => void;
  onChangeChatDetail: (detail: ChatDetail) => void;
  onChangeAutoCompactOverride: (override: string | undefined) => void;
  onError: (message: string) => void;
  /** Close the logout confirm and show its outcome as the banner. */
  onLogoutResult: (message: string) => void;
  onRestorePrompt: (text: string) => void;
  onCopyTarget: (target: CopyTarget) => void;
  onConfirmInit: () => void;
  onSessionlessSlash?: (slash: ParsedSlashCommand) => "handled" | "needs_session" | "unknown";
  onHoveredPreviewChange?: (preview: SessionPreviewInfo) => void;
}

export interface OverlayHostProps {
  overlay: Overlay;
  /** The active session; every overlay except `sessions` needs it. */
  session: SessionState | null;
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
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
  accentColor: SessionAccentColor | undefined;
  launchAutoCompact: ParsedAutoCompactOverride | null;
  quotaState: QuotaViewState | null;
  remoteControl?: RemoteControl | undefined;
  remoteStatus?: RemoteControlStatus | null;
  newSessionDefaults: NewSessionDefaults;
  statsTurns: readonly TurnStatRecord[];
  appVersion?: string | undefined;
  agyVersion?: string | undefined;
  handlers: OverlayHandlers;
}

/** Renders the single open overlay; the caller decides it takes precedence over permission and ask-question modals. */
export function OverlayHost({
  overlay,
  session,
  store,
  client,
  workspaceRoot,
  columns,
  sessionsRows,
  mascotState,
  mouseEnabled,
  overlayBudgetRows,
  hasMessages,
  localConfig,
  localMeta,
  accentColor,
  launchAutoCompact,
  quotaState,
  remoteControl,
  remoteStatus = null,
  newSessionDefaults,
  statsTurns,
  appVersion,
  agyVersion,
  handlers,
}: OverlayHostProps): React.JSX.Element {
  switch (overlay.kind) {
    case "sessions":
      return (
        <SessionsOverlay
          store={store}
          client={client}
          workspaceRoot={workspaceRoot}
          activeSessionId={session?.sessionId ?? null}
          mascotState={mascotState}
          mouseEnabled={mouseEnabled}
          columns={columns}
          rows={sessionsRows}
          focus={overlay.focus}
          resumeFilter={overlay.resumeFilter}
          agyVersion={agyVersion}
          accountTier={store.getAccountTier()}
          modelId={session?.modelId ?? newSessionDefaults?.modelId}
          effort={session?.thoughtLevel ?? newSessionDefaults?.effort}
          quotaState={quotaState}
          newSessionDefaults={newSessionDefaults}
          onClose={handlers.onClose}
          onError={handlers.onError}
          onRestorePrompt={handlers.onRestorePrompt}
          {...(handlers.onSessionlessSlash
            ? { onSessionlessSlash: handlers.onSessionlessSlash }
            : {})}
          {...(handlers.onHoveredPreviewChange
            ? { onHoveredPreviewChange: handlers.onHoveredPreviewChange }
            : {})}
        />
      );
    case "picker": {
      if (!session) {
        return <></>;
      }
      if (overlay.picker === "thought_level") {
        return (
          <EffortPicker
            key="thought_level"
            session={session}
            savedDefaultEffort={localConfig.defaultEffort}
            statsTurns={statsTurns}
            maxHeightRows={overlayBudgetRows}
            onSelect={handlers.onSelectEffort}
            onClose={handlers.onClose}
          />
        );
      }
      if (overlay.picker === "model") {
        return (
          <ModelPicker
            key="model"
            session={session}
            hasHistory={hasMessages}
            maxHeightRows={overlayBudgetRows}
            onSelect={handlers.onSelectModelAndEffort}
            onClose={handlers.onClose}
          />
        );
      }
      return (
        <ConfigPicker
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
    case "logout":
      return (
        <LogoutConfirm
          key="logout"
          onConfirm={() => {
            if (!client.logout) {
              return Promise.reject(new Error(LOGOUT_UNSUPPORTED_MESSAGE));
            }
            return client.logout();
          }}
          onClose={handlers.onClose}
          onResult={handlers.onLogoutResult}
        />
      );
    case "init_confirm":
      return (
        <InitConfirm
          key="init_confirm"
          onConfirm={handlers.onConfirmInit}
          onClose={handlers.onClose}
        />
      );
    case "copy":
      return (
        <CopyPicker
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
        <ContextPanel
          key="context"
          session={session}
          launchAutoCompact={launchAutoCompact}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onClose={handlers.onClose}
        />
      );
    case "settings":
      return (
        <SettingsModal
          key="settings"
          initialTab={overlay.tab}
          session={session}
          overrideTitle={session ? localMeta[session.sessionId]?.title : undefined}
          workspaceRoot={workspaceRoot}
          appVersion={appVersion}
          agyVersion={agyVersion}
          agentInfo={store.getAgentInfo()}
          accountTier={store.getAccountTier()}
          localConfig={localConfig}
          launchAutoCompact={launchAutoCompact}
          quotaState={quotaState}
          remoteControl={remoteControl}
          remoteStatus={remoteStatus}
          statsTurns={statsTurns}
          maxHeightRows={overlayBudgetRows}
          columns={columns}
          onToggleQuota={handlers.onToggleQuota}
          onRefreshQuota={handlers.onRefreshQuota}
          onChangeDefaultModel={handlers.onChangeDefaultModel}
          onChangeDefaultMode={handlers.onChangeDefaultMode}
          onChangeDefaultEffort={handlers.onChangeDefaultEffort}
          onChangeStickyHeader={handlers.onChangeStickyHeader}
          {...(handlers.onChangeHeaderSize
            ? { onChangeHeaderSize: handlers.onChangeHeaderSize }
            : {})}
          onChangeFileIcons={handlers.onChangeFileIcons}
          onChangeChatDetail={handlers.onChangeChatDetail}
          onChangeAutoCompactOverride={handlers.onChangeAutoCompactOverride}
          onClose={handlers.onClose}
        />
      );
  }
}
