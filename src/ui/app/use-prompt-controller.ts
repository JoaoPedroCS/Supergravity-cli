import type React from "react";
import { useCallback, useMemo } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { RemoteControl } from "../../acp/remote-control.js";
import type { DoctorReport } from "../../engine/doctor.js";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../../domain/ids.js";
import type { ClipboardContent } from "../../input/clipboard.js";
import type { ParsedAutoCompactOverride } from "../../store/auto-compact.js";
import type { LocalConfig, LocalConfigPatch } from "../../store/local-config.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { SessionStore } from "../../store/session-store.js";
import type { PromptImage } from "../../types/acp.js";
import type { AcpClientLike } from "../App.js";
import type { ClipboardTextWriter } from "../copy-targets.js";
import type { NewSessionDefaults } from "../new-session.js";
import type { PromptInputHandle } from "../PromptInput.js";
import type { DraftBinding, DraftSnapshot } from "../prompt-editing.js";
import { type ScrollbackTerminalIo, useScrollback } from "../scrollback.js";
import type { TerminalModes } from "../terminal-suspend.js";
import { type EditDraft, useExternalEditor } from "../use-external-editor.js";
import type { MainPromptSharedProps } from "./MainPrompt.js";
import type { Overlay } from "./overlay.js";
import { type LocalCommandDeps, useLocalCommands } from "./use-local-commands.js";
import { usePromptSubmission } from "./use-prompt-submission.js";
import { usePromptWiring } from "./use-prompt-wiring.js";
import { useActiveSessionUserPrompts } from "./use-store-snapshots.js";

export interface TranscriptViewState {
  columns: number;
  contentWidth?: () => number;
  expanded: boolean;
  find: (query: string) => void;
  overrides: ReadonlyMap<string, boolean>;
}

export interface PromptControllerOptions {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: WorkspaceRoot;
  launchFolder: AbsolutePath;
  sessionFolder: AbsolutePath;
  activeSessionId: SessionId | null;
  promptSessionKey: string;
  columns: number;
  rows: number;
  mouseEnabled: boolean;
  localConfig: LocalConfig;
  localConfigRef: React.RefObject<LocalConfig>;
  newSessionDefaultsRef: React.RefObject<NewSessionDefaults>;
  transcriptViewRef: React.RefObject<TranscriptViewState>;
  quotaManager: QuotaManager | undefined;
  remoteControl: RemoteControl | undefined;
  activeAutoCompact: ParsedAutoCompactOverride | null;
  hasLocalConfigStore: boolean;
  onAutoCompactApplied: (next: ParsedAutoCompactOverride | null) => void;
  writeClipboardText: ClipboardTextWriter | undefined;
  readClipboardContent: (() => Promise<ClipboardContent>) | undefined;
  readClipboardImage: (() => Promise<PromptImage>) | undefined;
  localHistoryStore: LocalHistoryStore | undefined;
  terminalModes: TerminalModes | undefined;
  scrollbackIo: ScrollbackTerminalIo | undefined;
  editText: EditDraft | undefined;
  localCommandDeps: LocalCommandDeps | undefined;
  runDoctor?: (() => Promise<DoctorReport>) | undefined;
  promptInputRef: React.RefObject<PromptInputHandle | null>;
  draftBinding: DraftBinding;
  promptStash: React.RefObject<DraftSnapshot | null>;
  readOverlayKind?: () => Overlay["kind"] | null;
  setOverlay: React.Dispatch<React.SetStateAction<Overlay | null>>;
  closeOverlay: () => void;
  setBannerError: (message: string | null) => void;
  toggleQuota: (enabled: boolean) => void;
  updateConfig: (patch: LocalConfigPatch) => void;
  showStatusNotice: (message: string) => void;
  handleOpenSwitcher: () => void;
  onFocusQueue: () => boolean;
  onBlurQueue: () => void;
  onRemovePersistedSession: (sessionId: SessionId) => void;
}

export function usePromptController({
  store,
  client,
  workspaceRoot,
  launchFolder,
  sessionFolder,
  activeSessionId,
  promptSessionKey,
  columns,
  rows,
  mouseEnabled,
  localConfig,
  localConfigRef,
  newSessionDefaultsRef,
  transcriptViewRef,
  quotaManager,
  remoteControl,
  activeAutoCompact,
  hasLocalConfigStore,
  onAutoCompactApplied,
  writeClipboardText,
  readClipboardContent,
  readClipboardImage,
  localHistoryStore,
  terminalModes,
  scrollbackIo,
  editText,
  localCommandDeps,
  runDoctor,
  promptInputRef,
  draftBinding,
  promptStash,
  readOverlayKind,
  setOverlay,
  closeOverlay,
  setBannerError,
  toggleQuota,
  updateConfig,
  showStatusNotice,
  handleOpenSwitcher,
  onFocusQueue,
  onBlurQueue,
  onRemovePersistedSession,
}: PromptControllerOptions) {
  const editDraft = useExternalEditor(terminalModes, editText);
  const openScrollback = useScrollback(terminalModes, scrollbackIo, showStatusNotice, setBannerError);
  const localCommands = useLocalCommands(store, launchFolder, showStatusNotice, localCommandDeps);
  const activePrompts = useActiveSessionUserPrompts(store);

  const promptWiring = usePromptWiring({
    store,
    activeSessionId,
    activeSessionCwd: activePrompts?.cwd,
    activeSessionPrompts: activePrompts?.prompts,
    launchFolder,
    workspaceRoot,
    localHistoryStore,
    writeClipboardText,
    promptInputRef,
    closeOverlay,
    showStatusNotice,
    setBannerError,
  });

  const submission = usePromptSubmission({
    store,
    client,
    localConfigRef,
    newSessionDefaultsRef,
    workspaceRoot,
    launchFolder,
    transcriptViewRef,
    quotaManager,
    remoteControl,
    launchAutoCompact: activeAutoCompact,
    hasLocalConfigStore,
    onAutoCompactApplied,
    writeClipboardText,
    openScrollback,
    runDoctor,
    readOverlayKind,
    setOverlay,
    setBannerError,
    toggleQuota,
    updateConfig,
    showStatusNotice,
    promptInputRef,
    onRestoreDraft: promptWiring.restoreDraft,
    onFocusQueue,
    onBlurQueue,
    onRemovePersistedSession,
    localHistoryStore,
    onHistoryRecorded: promptWiring.bumpHistoryRevision,
  });

  const handleRunLocalCommand = useCallback(
    (command: string): boolean => {
      const sessionId = store.getActiveSession()?.sessionId;
      return sessionId ? localCommands.run(sessionId, command) : false;
    },
    [store, localCommands],
  );

  const imagesSupported = client.supportsImagePrompts?.() ?? false;
  const chrome = localConfig.chrome;
  const fileIcons = localConfig.fileIcons;
  const { pendingDraft, clearPendingDraft, handleCopySelection } = promptWiring;
  const { handleSubmitPrompt, handleSubmitDraft, handleCancelTurn, handleOpenHelp } = submission;
  const { historyEntries } = promptWiring;

  const sharedPromptProps = useMemo<MainPromptSharedProps>(
    () => ({
      chrome,
      promptInputRef,
      draftBinding,
      promptStash,
      mouseEnabled,
      columns,
      rows,
      pendingDraft,
      onPendingDraftConsumed: clearPendingDraft,
      workspaceRoot: sessionFolder,
      sessionId: activeSessionId,
      sessionKey: promptSessionKey,
      fileIcons,
      onSubmit: handleSubmitPrompt,
      onSubmitDraft: handleSubmitDraft,
      onCancel: handleCancelTurn,
      onOpenSwitcher: handleOpenSwitcher,
      onOpenHelp: handleOpenHelp,
      historyEntries,
      imagesSupported,
      editDraft,
      onAttachError: setBannerError,
      onCopySelection: handleCopySelection,
      ...(readClipboardContent ? { readClipboardContent } : {}),
      ...(readClipboardImage ? { readClipboardImage } : {}),
    }),
    [
      chrome,
      promptInputRef,
      draftBinding,
      promptStash,
      mouseEnabled,
      columns,
      rows,
      pendingDraft,
      clearPendingDraft,
      sessionFolder,
      activeSessionId,
      promptSessionKey,
      fileIcons,
      handleSubmitPrompt,
      handleSubmitDraft,
      handleCancelTurn,
      handleOpenSwitcher,
      handleOpenHelp,
      historyEntries,
      imagesSupported,
      editDraft,
      setBannerError,
      handleCopySelection,
      readClipboardContent,
      readClipboardImage,
    ],
  );

  return {
    editDraft,
    localCommands,
    promptWiring,
    submission,
    imagesSupported,
    handleRunLocalCommand,
    sharedPromptProps,
  };
}
