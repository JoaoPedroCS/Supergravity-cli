import { useEffect, useMemo, useRef, useState } from "react";
import { gitEnvForFolder } from "../../acp/workspace.js";
import {
  OutputWindow,
  startLocalCommand,
  type LocalCommandHandle,
  type LocalCommandResult,
} from "../../input/local-shell.js";
import type { SessionShellState } from "../use-shell-mode.js";
import type { SessionStore } from "../../store/session-store.js";
import type { ToolCallRecord } from "../../types/acp.js";
import { cleanTranscriptText } from "../../util/terminal-text.js";

/** Output updates for a running command are coalesced to at most one per this many ms. */
export const LOCAL_OUTPUT_FLUSH_MS = 100;

export interface LocalCommands {
  sessions: Map<string, SessionShellState>;
  /** Start `command` in the session's folder. False (with a notice) if one is already running there. */
  run(sessionId: string, command: string): boolean;
  /** Esc on the session's prompt: stops its command, then swallows Esc until it settles. */
  handleEscape(sessionId: string): boolean;
  /** The footer line for a session with a running command. */
  footer(sessionId: string | null): string | null;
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
  platform?: NodeJS.Platform;
}

function settledPatch(result: LocalCommandResult): Partial<ToolCallRecord> {
  if (result.error !== undefined) {
    return { status: "failed", resultText: cleanTranscriptText(`Couldn't start the shell: ${result.error}`, { scope: "prose" }) };
  }
  if (result.stopped) return { status: "failed", interrupted: true, ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}) };
  if (result.exitCode === 0) return { status: "completed", exitCode: 0 };
  return { status: "failed", ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}) };
}

/**
 * `!` commands, one per session, owned here rather than by the prompt so a view switch never
 * stops one. A reset or removed transcript stops its command; a late result is then ignored.
 */
export function useLocalCommands(
  store: SessionStore,
  folderFor: (sessionId: string) => string | undefined,
  notify: (message: string) => void,
  deps: LocalCommandDeps = {},
): LocalCommands {
  const sessions = useRef(new Map<string, SessionShellState>());
  const runningRef = useRef(new Map<string, Running>());
  const [, setVersion] = useState(0);
  const bump = (): void => setVersion((v) => v + 1);
  const latest = useRef({ folderFor, notify, deps });
  latest.current = { folderFor, notify, deps };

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
    const flush = (sessionId: string, record: Running): void => {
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

    const launch = async (sessionId: string, command: string, record: Running): Promise<void> => {
      const folder = latest.current.folderFor(sessionId) ?? process.cwd();
      const gitEnv = latest.current.deps.gitEnv ?? gitEnvForFolder;
      let env: NodeJS.ProcessEnv;
      try {
        env = (await gitEnv(folder, process.env)).env;
      } catch (error) {
        store.updateLocalCommand(sessionId, record.entryId, settledPatch({ exitCode: null, signal: null, stopped: false, error: String(error) }));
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
          ...(latest.current.deps.platform ? { platform: latest.current.deps.platform } : {}),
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
          latest.current.notify("A command is already running in this session · Esc stops it");
          return false;
        }
        const entryId = store.appendLocalCommand(sessionId, cleanTranscriptText(command, { keepLayout: true }));
        if (entryId === null) return false;
        const record: Running = { entryId, handle: null, stopRequested: false, output: new OutputWindow(), timer: null };
        runningRef.current.set(sessionId, record);
        bump();
        void launch(sessionId, command, record);
        return true;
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
        return record.stopRequested ? "Stopping the command…" : "! command running · Esc stops it";
      },
    };
  }, [store]);
}
