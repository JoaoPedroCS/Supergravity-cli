import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { gitEnvForFolder } from "../../acp/workspace.js";
import type { AbsolutePath, SessionId } from "../../domain/ids.js";
import {
  type LocalCommandHandle,
  type LocalCommandResult,
  OutputWindow,
  startLocalCommand,
} from "../../input/local-shell.js";
import type { SessionStore } from "../../store/session-store.js";
import type { ToolCallRecord } from "../../types/acp.js";
import { cleanTranscriptText } from "../../util/terminal-text.js";
import type { SessionShellState } from "../use-shell-mode.js";

const LOCAL_OUTPUT_FLUSH_MS = 100;

export interface LocalCommands {
  sessions: Map<string, SessionShellState>;
  run(sessionId: SessionId, command: string): boolean;
  isRunning(sessionId: SessionId | null): boolean;
  handleEscape(sessionId: SessionId): boolean;
  footer(sessionId: SessionId | null): string | null;
}

interface Running {
  entryId: string;
  handle: LocalCommandHandle | null;
  stopRequested: boolean;
  output: OutputWindow;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface LocalCommandDeps {
  gitEnv?: typeof gitEnvForFolder;
}

function settledPatch(result: LocalCommandResult): Partial<ToolCallRecord> {
  if (result.error !== undefined) {
    return { status: "failed", resultText: cleanTranscriptText(`Couldn't start the shell: ${result.error}`) };
  }
  if (result.stopped) return { status: "failed", interrupted: true };
  if (result.exitCode === 0) return { status: "completed", exitCode: 0 };
  return { status: "failed", ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}) };
}

export function useLocalCommands(
  store: SessionStore,
  launchFolder: AbsolutePath,
  notify: (message: string) => void,
  deps: LocalCommandDeps = {},
): LocalCommands {
  const sessions = useRef(new Map<string, SessionShellState>());
  const runningRef = useRef(new Map<SessionId, Running>());
  const [, setVersion] = useState(0);
  const bump = useCallback((): void => setVersion((v) => v + 1), []);
  const latest = useRef({ launchFolder, notify, deps });
  latest.current = { launchFolder, notify, deps };

  useEffect(
    () =>
      store.subscribeTranscriptDrops((sessionId) => {
        for (const key of sessions.current.keys()) {
          if (key.startsWith(sessionId + "\0")) sessions.current.delete(key);
        }
        const record = runningRef.current.get(sessionId);
        if (!record) return;
        record.stopRequested = true;
        record.handle?.stop();
      }),
    [store],
  );
  useEffect(
    () => () => {
      for (const record of runningRef.current.values()) {
        record.stopRequested = true;
        record.handle?.stop();
      }
    },
    [],
  );

  return useMemo<LocalCommands>(() => {
    const flush = (sessionId: SessionId, record: Running): void => {
      if (record.timer) clearTimeout(record.timer);
      record.timer = null;
      const { head, tail, omittedBytes } = record.output.read();
      const shownHead = cleanTranscriptText(omittedBytes ? head : head + tail, { keepLayout: true });
      const shownTail = omittedBytes ? cleanTranscriptText(tail, { keepLayout: true }) : "";
      store.updateLocalCommand(sessionId, record.entryId, {
        resultText: shownHead + shownTail,
        ...(omittedBytes > 0 ? { resultTextCut: shownHead.length } : {}),
      });
    };

    const launch = async (sessionId: SessionId, command: string, record: Running): Promise<void> => {
      const folder = store.getSession(sessionId)?.cwd || latest.current.launchFolder;
      const gitEnv = latest.current.deps.gitEnv ?? gitEnvForFolder;
      let env: NodeJS.ProcessEnv;
      try {
        env = (await gitEnv(folder, process.env)).env;
      } catch (error) {
        store.updateLocalCommand(
          sessionId,
          record.entryId,
          settledPatch({ exitCode: null, signal: null, stopped: false, error: String(error) }),
        );
        runningRef.current.delete(sessionId);
        bump();
        return;
      }
      let result: LocalCommandResult;
      if (record.stopRequested || !store.hasLocalCommand(sessionId, record.entryId)) {
        result = { exitCode: null, signal: null, stopped: true };
      } else {
        record.handle = startLocalCommand({
          command,
          cwd: folder,
          env,
          output: record.output,
          onOutput: () => {
            record.timer ??= setTimeout(() => flush(sessionId, record), LOCAL_OUTPUT_FLUSH_MS);
          },
        });
        result = await record.handle.done;
      }
      flush(sessionId, record);
      store.updateLocalCommand(sessionId, record.entryId, settledPatch(result));
      if (runningRef.current.get(sessionId) === record) runningRef.current.delete(sessionId);
      bump();
    };

    return {
      sessions: sessions.current,
      run(sessionId, command) {
        if (runningRef.current.has(sessionId)) {
          latest.current.notify("A command is already running in this session; Esc stops it");
          return false;
        }
        const entryId = store.appendLocalCommand(sessionId, cleanTranscriptText(command, { keepLayout: true }));
        if (entryId === null) return false;
        const record: Running = {
          entryId,
          handle: null,
          stopRequested: false,
          output: new OutputWindow(),
          timer: null,
        };
        runningRef.current.set(sessionId, record);
        bump();
        void launch(sessionId, command, record);
        return true;
      },
      isRunning(sessionId) {
        return sessionId !== null && runningRef.current.has(sessionId);
      },
      handleEscape(sessionId) {
        const record = runningRef.current.get(sessionId);
        if (!record) return false;
        if (!record.stopRequested) {
          record.stopRequested = true;
          record.handle?.stop();
          bump();
        }
        return true;
      },
      footer(sessionId) {
        const record = sessionId ? runningRef.current.get(sessionId) : undefined;
        if (!record) return null;
        return record.stopRequested ? "Stopping the command…" : "! command running — Esc stops it";
      },
    };
  }, [store, bump]);
}
