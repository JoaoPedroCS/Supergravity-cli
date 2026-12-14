import { HintPreference } from "./hint-preference.js";
import React from "react";
import type { AcpClient } from "../acp/client.js";
import type { QuotaManager } from "../acp/quota.js";
import type { RemoteControl } from "../acp/remote-control.js";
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
import type { TerminalModes } from "./terminal-suspend.js";
import type { EditDraft } from "./use-external-editor.js";
import type { InternalErrorChannel } from "./app/internal-errors.js";
import type { LocalCommandDeps } from "./app/use-local-commands.js";
import { useAppController } from "./app/use-app-controller.js";
import { AppView } from "./AppView.js";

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
  /** The project root (the git toplevel): groups `/resume` and the open-session rows. */
  workspaceRoot: string;
  /**
   * Where new sessions open: the launch folder, or `--cwd`. Defaults to `workspaceRoot`. Also the
   * folder `@` mentions, pasted relative paths and transcript labels use when no session has a cwd.
   */
  launchFolder?: string;
  /** Whether mouse-wheel scrolling is active (disabled via `--no-mouse`). */
  mouseEnabled?: boolean;
  /** Unified clipboard reader for Ctrl+V (injectable for tests). */
  readClipboardContent?: () => Promise<ClipboardContent>;
  /** Clipboard image reader for Ctrl+V (injectable for tests). */
  readClipboardImage?: () => Promise<PromptImage>;
  /** Clipboard text writer for `/copy` (injectable for tests). */
  writeClipboardText?: ClipboardTextWriter;
  /** How long a first Ctrl+C on an empty input keeps the exit armed (default 2 s). */
  ctrlCExitWindowMs?: number;
  /** Account quota manager (omitted in tests that do not exercise quota). */
  quotaManager?: QuotaManager;
  /** Remote-control daemon wrapper (`/remote-control`); omitted in tests. */
  remoteControl?: RemoteControl;
  /** Snapshot taken before the first session creates state files. */
  firstLaunch?: boolean;
  /** Local persistent preferences (`config.json`), e.g. saved default effort. */
  localConfigStore?: LocalConfigStore;
  /** Local persistent workspace open sessions (`open-sessions.json`). */
  openSessionsStore?: LocalOpenSessionsStore;
  /** Local persistent prompt history (`history.json`). */
  localHistoryStore?: LocalHistoryStore;
  launchAutoCompact?: ParsedAutoCompactOverride | null;
  /** Local persistent usage stats store (`stats.jsonl`). */
  statsStore?: LocalStatsStore;
  /** App version string displayed in the Settings Status tab. */
  appVersion?: string;
  /** Detected agy CLI version string displayed in the Settings Status tab. */
  agyVersion?: string;
  /** Shown as the error banner at launch (e.g. a saved default that agy no longer offers). */
  startupWarning?: string;
  /** Internal errors the CLI survived (unhandled rejections), shown as the banner. */
  internalErrors?: InternalErrorChannel;
  /** The CLI's own terminal modes (mouse, auto-wrap), left and re-entered around Ctrl+Z. */
  terminalModes?: TerminalModes;
  /** Runs the external editor on a draft (injectable for tests). */
  editText?: EditDraft;
  /** Git environment lookup for local commands. */
  localCommandDeps?: LocalCommandDeps;
  /** Detected terminal background from OSC 11 / `COLORFGBG` (used when `config.theme === "auto"`). */
  detectedBackground?: ThemeBackground;
}

/**
 * Root Supergravity TUI application wiring `SessionStore`, `AcpClient`, and all UI views.
 */
export function App(props: AppProps): React.JSX.Element {
  const vm = useAppController(props);
  return (
    <HintPreference value={vm.localConfig.showHints}>
      <AppView vm={vm} />
    </HintPreference>
  );
}
