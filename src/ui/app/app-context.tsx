import React, { createContext, useContext } from "react";
import type { RemoteControl } from "../../acp/remote-control.js";
import type { AbsolutePath, SessionId, WorkspaceRoot } from "../../domain/ids.js";
import type { CheckpointService } from "../../git/checkpoints.js";
import type { LocalHistoryStore } from "../../store/local-history.js";
import type { LocalStatsStore } from "../../store/local-stats.js";
import type { SessionStore } from "../../store/session-store.js";
import type { PendingPermission } from "../../types/acp.js";
import type { AcpClientLike } from "../App.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import type { PromptChordController, PromptInputHandle } from "../PromptInput.js";
import type { DraftBinding, DraftSnapshot } from "../prompt-editing.js";
import type { SessionSwitchRequest } from "../prompt-key-router.js";
import type { ThemeBackground } from "../semantic-colors.js";
import type { EditDraft } from "../use-external-editor.js";
import type { InteractionEvent, InteractionOwner, UiEffect } from "./interaction-state.js";
import type { OverlayHandlers } from "./OverlayHost.js";
import type { TranscriptViewState } from "./use-prompt-controller.js";
import type { QueuedPrompt } from "./use-prompt-queue.js";
import type { SessionExpansion } from "./use-transcript-search.js";

export interface TranscriptEffectBridge {
  captureAndOpen: (sessionId: SessionId, query: string) => void;
  restoreScroll: () => void;
  clearSearch: () => void;
}

export interface AppActionsContextValue {
  readonly store: SessionStore;
  readonly client: AcpClientLike;
  readonly workspaceRoot: WorkspaceRoot;
  readonly launchFolder: AbsolutePath;
  readonly mouseEnabled: boolean;
  readonly remoteControl: RemoteControl | undefined;
  readonly statsStore: LocalStatsStore | undefined;
  readonly localHistoryStore: LocalHistoryStore | undefined;
  readonly checkpointService: CheckpointService | undefined;
  readonly appVersion: string | undefined;
  readonly agyVersion: string | undefined;
  readonly detectedBackground: ThemeBackground;
  readonly imagesSupported: boolean;
  readonly editDraft: EditDraft;
  readonly promptInputRef: React.RefObject<PromptInputHandle | null>;
  readonly agentsDraftBinding: DraftBinding;
  readonly agentsStashRef: React.RefObject<DraftSnapshot | null>;
  readonly askQuestionRef: React.RefObject<AskQuestionPickerHandle | null>;
  readonly transcriptViewRef: React.RefObject<TranscriptViewState>;
  readonly transcriptBridgeRef: React.RefObject<TranscriptEffectBridge>;
  readonly expansionStoreRef: React.RefObject<Map<string, SessionExpansion>>;
  readonly searchConsumedKeyRef: React.RefObject<boolean>;
  readonly overlayHandlers: OverlayHandlers;
  readonly closeOverlayKeepBanner: () => void;
  readonly onRemovePersistedSession: (sessionId: SessionId) => void;
  readonly onCycleMode: () => void;
  readonly onForceSend: (text: string, attachments?: Parameters<AcpClientLike["sendPrompt"]>[2]) => void;
  readonly onSubmitEmpty: () => void;
  readonly onRecallQueued: () => boolean;
  readonly onFocusQueue: () => boolean;
  readonly onSwitchSession: (request: SessionSwitchRequest) => boolean;
  readonly onBlurQueue: () => void;
  readonly readCanHandleQueueInput: () => boolean;
  readonly readLiveActiveQueue: () => readonly QueuedPrompt[];
  readonly markQueueKeyConsumed: () => void;
  readonly onQueueEdit: (index: number, item: QueuedPrompt) => void;
  readonly onQueueRemove: (index: number, item: QueuedPrompt) => void;
  readonly onQueueMove: (from: number, to: number, item: QueuedPrompt) => void;
  readonly onQueueTogglePause: () => void;
  readonly onQueueForceSend: (index: number, item: QueuedPrompt) => void;
  readonly onQueueClear: () => void;
  readonly showStatusNotice: (message: string) => void;
  readonly handleCopySelection: (text: string) => void;
  readonly readOwner: () => InteractionOwner;
  readonly isSessionSwitchPending: () => boolean;
  readonly dispatch: (event: InteractionEvent) => readonly UiEffect[];
  readonly readCanHandlePromptInput: () => boolean;
  readonly readIsTurnRunning: () => boolean;
  readonly consumeSearchKey: () => boolean;
  readonly handleShellActiveChange: (active: boolean, options?: { restore?: boolean }) => void;
  readonly chordController: PromptChordController;
  readonly handlePromptEscape: () => boolean;
  readonly handlePromptEscapeIdle: () => void;
  readonly handleRunLocalCommand: (command: string) => boolean;
  readonly handleSelectPermission: (optionId: string, shown: PendingPermission) => void;
  readonly handleCancelPermission: (shown: PendingPermission) => void;
  readonly handleSubmitAskQuestion: (answerText: string, sessionId: SessionId, questionId: string) => void;
  readonly handleDismissAskQuestion: (sessionId: SessionId, questionId: string) => void;
}

const AppActionsContext = createContext<AppActionsContextValue | null>(null);

export const AppActionsProvider = AppActionsContext.Provider;

export function useAppActions(): AppActionsContextValue {
  const ctx = useContext(AppActionsContext);
  if (!ctx) {
    throw new Error("useAppActions must be used within AppActionsProvider");
  }
  return ctx;
}
