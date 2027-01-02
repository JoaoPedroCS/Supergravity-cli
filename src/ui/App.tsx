import React from "react";
import { HintPreference } from "./hint-preference.js";
import type { AcpClient } from "../acp/client.js";
import type { AbsolutePath, WorkspaceRoot } from "../domain/ids.js";
import type { QuotaManager } from "../acp/quota.js";
import type { RemoteControl } from "../acp/remote-control.js";
import type { DoctorReport } from "../engine/doctor.js";
import type { CheckpointService } from "../git/checkpoints.js";
import type { ClipboardContent } from "../input/clipboard.js";
import type { ParsedAutoCompactOverride } from "../store/auto-compact.js";
import type { LocalConfigStore } from "../store/local-config.js";
import type { LocalHistoryStore } from "../store/local-history.js";
import type { LocalOpenSessionsStore } from "../store/local-open-sessions.js";
import type { LocalStatsStore } from "../store/local-stats.js";
import type { SessionStore } from "../store/session-store.js";
import type { PromptImage } from "../types/acp.js";
import type { ClipboardTextWriter } from "./copy-targets.js";
import type { ThemeBackground } from "./semantic-colors.js";
import type { ScrollbackTerminalIo } from "./scrollback.js";
import type { TerminalModes } from "./terminal-suspend.js";
import type { EditDraft } from "./use-external-editor.js";
import type { InternalErrorChannel } from "./app/internal-errors.js";
import type { LocalCommandDeps } from "./app/use-local-commands.js";
import { AppActionsProvider } from "./app/app-context.js";
import { noteRender } from "./app/render-observer.js";
import { useAppController } from "./app/use-app-controller.js";
import { AppView } from "./AppView.js";
import { SessionSwitchGuardProvider } from "./input-adapter.js";

export type AcpClientLike = Pick<
  AcpClient,
  | "createSession"
  | "listSessions"
  | "loadSession"
  | "reloadSession"
  | "forkSession"
  | "addDirectory"
  | "sendPrompt"
  | "cancelTurn"
  | "closeSession"
  | "setModel"
  | "setConfigOption"
  | "resolvePermission"
> &
  Partial<
    Pick<
      AcpClient,
      "supportsImagePrompts" | "logout" | "isLoggedOut" | "restart" | "updateOrchestratorConfig" | "orchestrator"
    >
  >;

export interface AppProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  launchFolder?: AbsolutePath;
  mouseEnabled?: boolean;
  readClipboardContent?: () => Promise<ClipboardContent>;
  readClipboardImage?: () => Promise<PromptImage>;
  writeClipboardText?: ClipboardTextWriter;
  ctrlCExitWindowMs?: number;
  quotaManager?: QuotaManager;
  remoteControl?: RemoteControl;
  firstLaunch?: boolean;
  localConfigStore?: LocalConfigStore;
  openSessionsStore?: LocalOpenSessionsStore;
  localHistoryStore?: LocalHistoryStore;
  checkpointService?: CheckpointService;
  launchAutoCompact?: ParsedAutoCompactOverride | null;
  statsStore?: LocalStatsStore;
  appVersion?: string;
  agyVersion?: string;
  startup?: import("../engine/launch-session.js").StartupIntent;
  startupWarning?: string;
  internalErrors?: InternalErrorChannel;
  terminalModes?: TerminalModes;
  scrollbackIo?: ScrollbackTerminalIo;
  editText?: EditDraft;
  localCommandDeps?: LocalCommandDeps;
  runDoctor?: () => Promise<DoctorReport>;
  detectedBackground?: ThemeBackground;
}

export function App(props: AppProps): React.JSX.Element {
  const state = useAppController(props);
  noteRender("appRoot");
  return (
    <HintPreference value={state.showHints}>
      <SessionSwitchGuardProvider value={state.actionsContext.isSessionSwitchPending}>
        <AppActionsProvider value={state.actionsContext}>
          <AppView
            sessionSlice={state.sessionSlice}
            chromeSlice={state.chromeSlice}
            layoutSlice={state.layoutSlice}
            overlaySlice={state.overlaySlice}
            promptSlice={state.promptSlice}
          />
        </AppActionsProvider>
      </SessionSwitchGuardProvider>
    </HintPreference>
  );
}
