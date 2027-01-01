import React from "react";
import type { SessionId } from "../../domain/ids.js";
import type { ClipboardContent } from "../../input/clipboard.js";
import type { Chrome, FileIconMode } from "../../store/local-config.js";
import type { AvailableCommand, PromptAttachments, PromptImage } from "../../types/acp.js";
import {
  type PendingDraft,
  type PromptChordController,
  PromptInput,
  type PromptInputHandle,
  type PromptSubmission,
} from "../PromptInput.js";
import type { DraftBinding, DraftSnapshot } from "../prompt-editing.js";
import type { SessionSwitchRequest } from "../prompt-key-router.js";
import type { EditDraft } from "../use-external-editor.js";
import type { SessionShellState } from "../use-shell-mode.js";

export interface MainPromptSharedProps {
  chrome: Chrome;
  promptInputRef: React.RefObject<PromptInputHandle | null>;
  draftBinding: DraftBinding;
  promptStash: React.RefObject<DraftSnapshot | null>;
  mouseEnabled: boolean;
  columns: number;
  rows: number;
  pendingDraft: PendingDraft | null;
  onPendingDraftConsumed: (id: number) => void;
  workspaceRoot: string;
  sessionId: SessionId | null;
  sessionKey: string;
  fileIcons: FileIconMode;
  onSubmit: (text: string, attachments?: PromptAttachments) => void;
  onSubmitDraft?: (submission: PromptSubmission) => void;
  onCancel: () => void;
  onOpenSwitcher: () => void;
  onOpenHelp: () => void;
  historyEntries: readonly string[];
  imagesSupported: boolean;
  editDraft: EditDraft;
  onAttachError: (message: string | null) => void;
  onCopySelection: (text: string) => void;
  readClipboardContent?: () => Promise<ClipboardContent>;
  readClipboardImage?: () => Promise<PromptImage>;
}

export interface MainPromptProps {
  shared: MainPromptSharedProps;
  disabled: boolean;
  isTurnRunning: boolean;
  availableCommands: AvailableCommand[];
  maxRows: number;
  accentColor?: string;
  borderLabel?: { text: string; color?: string };
  onForceSend?: (text: string, attachments?: PromptAttachments) => void;
  onSubmitEmpty?: () => void;
  onRecallQueued?: () => boolean;
  onFocusQueue?: () => boolean;
  onSwitchSession?: (request: SessionSwitchRequest) => boolean;
  onCycleMode?: () => void;
  chordKeys?: boolean;
  turnKey?: string | null;
  onNotice?: (message: string) => void;
  shellSessions?: Map<string, SessionShellState>;
  onRunCommand?: (command: string) => boolean;
  onEscape?: () => boolean;
  onEscapeIdle?: () => void;
  readCanHandleInput?: () => boolean;
  readIsTurnRunning?: () => boolean;
  consumePriorKey?: () => boolean;
  onShellActiveChange?: (active: boolean, options?: { restore?: boolean }) => void;
  chordController?: PromptChordController;
}

export function MainPrompt({
  shared,
  disabled,
  isTurnRunning,
  availableCommands,
  maxRows,
  accentColor,
  borderLabel,
  onForceSend,
  onSubmitEmpty,
  onRecallQueued,
  onFocusQueue,
  onSwitchSession,
  onCycleMode,
  chordKeys,
  turnKey,
  onNotice,
  shellSessions,
  onRunCommand,
  onEscape,
  onEscapeIdle,
  readCanHandleInput,
  readIsTurnRunning,
  consumePriorKey,
  onShellActiveChange,
  chordController,
}: MainPromptProps): React.JSX.Element {
  return (
    <PromptInput
      chrome={shared.chrome}
      ref={shared.promptInputRef}
      draftBinding={shared.draftBinding}
      stash={shared.promptStash}
      disabled={disabled}
      mouseEnabled={shared.mouseEnabled}
      isTurnRunning={isTurnRunning}
      availableCommands={availableCommands}
      {...(accentColor ? { accentColor } : {})}
      {...(borderLabel ? { borderLabel } : {})}
      columns={shared.columns}
      rows={shared.rows}
      maxRows={maxRows}
      pendingDraft={shared.pendingDraft}
      onPendingDraftConsumed={shared.onPendingDraftConsumed}
      workspaceRoot={shared.workspaceRoot}
      sessionId={shared.sessionId}
      sessionKey={shared.sessionKey}
      fileIcons={shared.fileIcons}
      onSubmit={shared.onSubmit}
      {...(shared.onSubmitDraft ? { onSubmitDraft: shared.onSubmitDraft } : {})}
      {...(onForceSend ? { onForceSend } : {})}
      {...(onSubmitEmpty ? { onSubmitEmpty } : {})}
      {...(onRecallQueued ? { onRecallQueued } : {})}
      {...(onFocusQueue ? { onFocusQueue } : {})}
      {...(onSwitchSession ? { onSwitchSession } : {})}
      onCancel={shared.onCancel}
      onOpenSwitcher={shared.onOpenSwitcher}
      onOpenHelp={shared.onOpenHelp}
      {...(onCycleMode ? { onCycleMode } : {})}
      historyEntries={shared.historyEntries}
      imagesSupported={shared.imagesSupported}
      editDraft={shared.editDraft}
      {...(chordKeys ? { chordKeys } : {})}
      {...(turnKey !== undefined ? { turnKey } : {})}
      {...(onNotice ? { onNotice } : {})}
      {...(shellSessions ? { shellSessions } : {})}
      {...(onRunCommand ? { onRunCommand } : {})}
      {...(onEscape ? { onEscape } : {})}
      {...(onEscapeIdle ? { onEscapeIdle } : {})}
      {...(readCanHandleInput ? { readCanHandleInput } : {})}
      {...(readIsTurnRunning ? { readIsTurnRunning } : {})}
      {...(consumePriorKey ? { consumePriorKey } : {})}
      {...(onShellActiveChange ? { onShellActiveChange } : {})}
      {...(chordController ? { chordController } : {})}
      onAttachError={shared.onAttachError}
      onCopySelection={shared.onCopySelection}
      {...(shared.readClipboardContent ? { readClipboardContent: shared.readClipboardContent } : {})}
      {...(shared.readClipboardImage ? { readClipboardImage: shared.readClipboardImage } : {})}
    />
  );
}
