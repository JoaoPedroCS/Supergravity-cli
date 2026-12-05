import React, {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Box, Text } from "ink";
import type { AcpClient } from "../acp/client.js";
import { filterSessionsByRoot } from "../acp/workspace.js";
import type { SessionStore } from "../store/session-store.js";
import type { AskQuestionItem, SessionState } from "../types/acp.js";
import { AskQuestionPicker } from "./AskQuestionPicker.js";
import { ChatStream } from "./ChatStream.js";
import { ConfigPicker } from "./ConfigPicker.js";
import { Header } from "./Header.js";
import { PermissionModal } from "./PermissionModal.js";
import { PromptInput, type PickerKind } from "./PromptInput.js";
import {
  SessionSwitcher,
  type PastSessionSummary,
} from "./SessionSwitcher.js";
import { StatusLine } from "./StatusLine.js";

export type AcpClientLike = Pick<
  AcpClient,
  | "createSession"
  | "listSessions"
  | "loadSession"
  | "sendPrompt"
  | "cancelTurn"
  | "closeSession"
  | "setModel"
  | "setConfigOption"
  | "resolvePermission"
>;

export interface AppProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
}

function findPendingAskQuestions(
  session: SessionState | null,
): AskQuestionItem[] | null {
  if (!session || session.status !== "waiting_input") {
    return null;
  }

  for (let i = session.entries.length - 1; i >= 0; i -= 1) {
    const entry = session.entries[i];
    if (!entry) {
      continue;
    }
    for (let j = entry.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = entry.toolCalls[j];
      if (
        tc &&
        (tc.name === "ask_question" ||
          (tc.name === "" && tc.title === "ask_question"))
      ) {
        if (tc.status === "pending" && tc.questions && tc.questions.length > 0) {
          return tc.questions;
        }
        return null;
      }
    }
  }
  return null;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SessionSwitcherOverlayProps {
  store: SessionStore;
  client: AcpClientLike;
  workspaceRoot: string;
  activeSessionId: string | null;
  onClose: () => void;
}

/**
 * Isolated subscriber for throttled switcher badges so background session updates
 * never re-render the active chat stream while the switcher is closed.
 */
function SessionSwitcherOverlay({
  store,
  client,
  workspaceRoot,
  activeSessionId,
  onClose,
}: SessionSwitcherOverlayProps): React.JSX.Element {
  const subscribeBadges = useCallback(
    (listener: () => void) => store.subscribeBadges(listener),
    [store],
  );
  const getBadgesSnapshot = useCallback(
    () => store.getBadgeSummaries(),
    [store],
  );
  const badges = useSyncExternalStore(
    subscribeBadges,
    getBadgesSnapshot,
    getBadgesSnapshot,
  );

  const [pastSessions, setPastSessions] = useState<PastSessionSummary[]>([]);

  useEffect(() => {
    let cancelled = false;
    void client
      .listSessions()
      .then((listed) => {
        if (cancelled) {
          return;
        }
        const scoped = filterSessionsByRoot(listed, workspaceRoot).filter(
          (s) => !store.getSession(s.sessionId),
        );
        setPastSessions(scoped);
      })
      .catch(() => {
        if (!cancelled) {
          setPastSessions([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [client, store, workspaceRoot]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      store.setActiveSession(sessionId);
      onClose();
    },
    [store, onClose],
  );

  const handleNewSession = useCallback(() => {
    onClose();
    void client
      .createSession(workspaceRoot)
      .then((newId) => {
        store.setActiveSession(newId);
      })
      .catch(() => {});
  }, [client, store, workspaceRoot, onClose]);

  const handleResumeSession = useCallback(
    (sessionId: string, cwd: string) => {
      onClose();
      void client
        .loadSession(sessionId, cwd)
        .then(() => {
          store.setActiveSession(sessionId);
        })
        .catch(() => {});
    },
    [client, store, onClose],
  );

  const handleStopSession = useCallback(
    (sessionId: string) => {
      void client.closeSession(sessionId).catch(() => {});
    },
    [client],
  );

  const handleRemoveSession = useCallback(
    (sessionId: string) => {
      store.removeSession(sessionId);
    },
    [store],
  );

  return (
    <SessionSwitcher
      badges={badges}
      activeSessionId={activeSessionId}
      pastSessions={pastSessions}
      onSelectSession={handleSelectSession}
      onNewSession={handleNewSession}
      onResumeSession={handleResumeSession}
      onStopSession={handleStopSession}
      onRemoveSession={handleRemoveSession}
      onClose={onClose}
    />
  );
}

/**
 * Root Anti-Friction TUI application wiring `SessionStore`, `AcpClient`, and all UI views.
 */
export function App({
  store,
  client,
  workspaceRoot,
}: AppProps): React.JSX.Element {
  const subscribeActive = useCallback(
    (listener: () => void) => store.subscribeActive(listener),
    [store],
  );
  const getActiveSnapshot = useCallback(
    () => store.getActiveSession(),
    [store],
  );
  const activeSession = useSyncExternalStore(
    subscribeActive,
    getActiveSnapshot,
    getActiveSnapshot,
  );

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [activePicker, setActivePicker] = useState<PickerKind | null>(null);

  const pendingAskQuestions = useMemo(
    () => findPendingAskQuestions(activeSession),
    [activeSession],
  );

  const activeSessionId = activeSession?.sessionId ?? null;

  const handleSubmitPrompt = useCallback(
    (text: string) => {
      if (!activeSessionId) {
        return;
      }
      void client.sendPrompt(activeSessionId, text).catch(() => {});
    },
    [client, activeSessionId],
  );

  const handleCancelTurn = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId]);

  const handleOpenSwitcher = useCallback(() => {
    setActivePicker(null);
    setSwitcherOpen(true);
  }, []);

  const handleCloseSwitcher = useCallback(() => {
    setSwitcherOpen(false);
  }, []);

  const handleOpenPicker = useCallback((kind: PickerKind) => {
    setSwitcherOpen(false);
    setActivePicker(kind);
  }, []);

  const handleClosePicker = useCallback(() => {
    setActivePicker(null);
  }, []);

  const handleSelectModel = useCallback(
    (modelId: string) => {
      setActivePicker(null);
      if (!activeSessionId) {
        return;
      }
      void client.setModel(activeSessionId, modelId).catch((error) => {
        store.setSessionError(activeSessionId, formatError(error));
      });
    },
    [client, store, activeSessionId],
  );

  const handleSelectConfig = useCallback(
    (configId: string, value: string) => {
      setActivePicker(null);
      if (!activeSessionId) {
        return;
      }
      void client
        .setConfigOption(activeSessionId, configId, value)
        .catch((error) => {
          store.setSessionError(activeSessionId, formatError(error));
        });
    },
    [client, store, activeSessionId],
  );

  const handlePermissionSelect = useCallback(
    (optionId: string) => {
      if (!activeSessionId) {
        return;
      }
      client.resolvePermission(activeSessionId, {
        outcome: "selected",
        optionId,
      });
    },
    [client, activeSessionId],
  );

  const handlePermissionCancel = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    client.resolvePermission(activeSessionId, { outcome: "cancelled" });
    void client.cancelTurn(activeSessionId).catch(() => {});
  }, [client, activeSessionId]);

  const handleAskQuestionSubmit = useCallback(
    (answerText: string) => {
      if (!activeSessionId) {
        return;
      }
      store.markAskQuestionAnswered(activeSessionId);
      void client.sendPrompt(activeSessionId, answerText).catch(() => {});
    },
    [client, store, activeSessionId],
  );

  const handleAskQuestionDismiss = useCallback(() => {
    if (!activeSessionId) {
      return;
    }
    store.restoreAskQuestionChoices(activeSessionId);
  }, [store, activeSessionId]);

  if (!activeSession) {
    return (
      <Box flexDirection="column">
        {switcherOpen ? (
          <SessionSwitcherOverlay
            store={store}
            client={client}
            workspaceRoot={workspaceRoot}
            activeSessionId={null}
            onClose={handleCloseSwitcher}
          />
        ) : (
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor="gray"
            paddingX={1}
          >
            <Text bold color="cyan">
              Anti-Friction
            </Text>
            <Text dimColor>
              No active session. Press ← to open Sessions or create a new one.
            </Text>
          </Box>
        )}
        <PromptInput
          disabled={switcherOpen}
          isTurnRunning={false}
          availableCommands={[]}
          onSubmit={handleSubmitPrompt}
          onCancel={handleCancelTurn}
          onOpenSwitcher={handleOpenSwitcher}
          onOpenPicker={handleOpenPicker}
        />
      </Box>
    );
  }

  const pendingPermission = activeSession.pendingPermission;
  const hasOverlay =
    switcherOpen ||
    activePicker !== null ||
    pendingPermission !== null ||
    pendingAskQuestions !== null;

  const isTurnRunning =
    activeSession.status === "thinking" ||
    activeSession.status === "working" ||
    activeSession.status === "waiting_approval";

  return (
    <Box flexDirection="column">
      <Header session={activeSession} />

      <ChatStream
        key={activeSession.sessionId}
        entries={activeSession.entries}
        activeTurn={activeSession.activeTurn}
        hideTrailingChoices={pendingAskQuestions !== null}
      />

      {switcherOpen ? (
        <SessionSwitcherOverlay
          store={store}
          client={client}
          workspaceRoot={workspaceRoot}
          activeSessionId={activeSession.sessionId}
          onClose={handleCloseSwitcher}
        />
      ) : activePicker !== null ? (
        <ConfigPicker
          kind={activePicker}
          session={activeSession}
          onSelectModel={handleSelectModel}
          onSelectConfig={handleSelectConfig}
          onClose={handleClosePicker}
        />
      ) : pendingPermission !== null ? (
        <PermissionModal
          permission={pendingPermission}
          onSelect={handlePermissionSelect}
          onCancel={handlePermissionCancel}
        />
      ) : pendingAskQuestions !== null ? (
        <AskQuestionPicker
          questions={pendingAskQuestions}
          onSubmit={handleAskQuestionSubmit}
          onDismiss={handleAskQuestionDismiss}
        />
      ) : null}

      <PromptInput
        disabled={hasOverlay}
        isTurnRunning={isTurnRunning}
        availableCommands={activeSession.availableCommands}
        onSubmit={handleSubmitPrompt}
        onCancel={handleCancelTurn}
        onOpenSwitcher={handleOpenSwitcher}
        onOpenPicker={handleOpenPicker}
      />

      <StatusLine
        turnUsage={activeSession.turnUsage}
        contextUsage={activeSession.contextUsage}
      />
    </Box>
  );
}
