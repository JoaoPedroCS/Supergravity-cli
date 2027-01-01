import { type DOMElement, useBoxMetrics } from "ink";
import type React from "react";
import type { Chrome, HeaderSize } from "../../store/local-config.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type { PendingPermission } from "../../types/acp.js";
import { activityDockRows } from "../ActivityDock.js";
import type { AskQuestionPickerHandle } from "../AskQuestionPicker.js";
import { type BannerMessage, bannerRows } from "../ErrorBanner.js";
import { MASCOT_MIN_COLUMNS } from "../layout-rect.js";
import type { PromptInputHandle } from "../PromptInput.js";
import { queuedPromptRows } from "../QueuedPrompts.js";
import type { TerminalModes } from "../terminal-suspend.js";
import type { InteractionOwner } from "./interaction-state.js";
import { useCtrlCExit } from "./use-ctrl-c-exit.js";
import { useLayoutBudget } from "./use-layout-budget.js";
import { useRedraw } from "./use-redraw.js";
import type { ActiveSessionActivity } from "./use-store-snapshots.js";
import { useSuspendKey } from "./use-suspend-key.js";

export interface TerminalLayoutOptions {
  store: SessionStore;
  columns: number;
  rows: number;
  terminalModes: TerminalModes | undefined;
  showStatusNotice: (message: string) => void;
  promptBoxRef: React.RefObject<DOMElement | null>;
  banner: BannerMessage | null;
  hasMessages: boolean;
  hasOverlay: boolean;
  hasError: boolean;
  pendingPermission: PendingPermission | null;
  permissionDetailLineCount?: number;
  headerScrollsWithChat: boolean;
  headerSize: HeaderSize | undefined;
  chrome: Chrome;
  searching: boolean;
  activity: ActiveSessionActivity | null;
  activeQueueLength: number;
  queueFocused?: boolean;
  isInputSuppressed?: () => boolean;
}

export function useTerminalLayout({
  store,
  columns,
  rows,
  terminalModes,
  showStatusNotice,
  promptBoxRef,
  banner,
  hasMessages,
  hasOverlay,
  hasError,
  pendingPermission,
  permissionDetailLineCount,
  headerScrollsWithChat,
  headerSize,
  chrome,
  searching,
  activity,
  activeQueueLength,
  queueFocused = false,
  isInputSuppressed,
}: TerminalLayoutOptions) {
  useRedraw(terminalModes, isInputSuppressed);
  useSuspendKey(
    terminalModes,
    () => store.listSessions().some((session) => isSessionTurnRunning(session.status)),
    showStatusNotice,
    isInputSuppressed,
  );

  const promptMetrics = useBoxMetrics(promptBoxRef);
  const bannerHeight = bannerRows(banner, columns);
  const mascotFitsWidth = columns >= MASCOT_MIN_COLUMNS;

  const layout = useLayoutBudget({
    rows,
    columns,
    hasMessages,
    hasOverlay,
    hasError,
    mascotFitsWidth,
    pendingPermission,
    bannerRows: bannerHeight,
    headerScrollsWithChat,
    headerSize,
    chrome,
    searching,
    ...(promptMetrics.hasMeasured ? { promptRows: promptMetrics.height } : {}),
    dockWantedRows: activity
      ? activityDockRows(activity, activity.liveBuilders) +
        queuedPromptRows(activeQueueLength, { focused: queueFocused })
      : queuedPromptRows(activeQueueLength, { focused: queueFocused }),
    ...(permissionDetailLineCount !== undefined ? { permissionDetailLineCount } : {}),
  });

  const queueRows = Math.min(queuedPromptRows(activeQueueLength, { focused: queueFocused }), layout.dockMaxRows);

  return {
    columns,
    rows,
    bannerHeight,
    layout,
    queueRows,
  };
}

export function useExitNotice(options: {
  exitWindowMs: number;
  overlayOpen: boolean;
  askOpen: boolean;
  readOwner: () => InteractionOwner;
  isInputSuppressed?: () => boolean;
  queuedPromptCount: number;
  activeBackgroundTaskCount: number;
  promptRef: React.RefObject<PromptInputHandle | null>;
  askRef: React.RefObject<AskQuestionPickerHandle | null>;
}): string | null {
  return useCtrlCExit(options).exitNotice;
}
