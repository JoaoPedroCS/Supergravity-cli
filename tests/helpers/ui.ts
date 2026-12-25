import React, { act } from "react";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { render as inkRender } from "ink";
import type { SessionState } from "../../src/types/acp.js";
import { absPath, sid } from "./ids.js";

export function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: sid("s-1"),
    cwd: absPath("/workspace/app"),
    additionalDirectories: [],
    title: "Main session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    availableCommands: [{ name: "compact", description: "Compact context" }],
    entries: [],
    activeTurn: null,
    taskSteps: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...overrides,
  };
}

export async function pressEsc(stdin: { write: (data: string) => void }): Promise<void> {
  await act(async () => {
    stdin.write("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 35));
  });
}

export async function flushMicrotasks(rounds = 3): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

const frameSubscribers = new WeakMap<() => string, (listener: () => void) => () => void>();

export async function waitForFrame(
  readFrame: () => string,
  predicate: (frame: string) => boolean,
  timeoutMs = 1500,
): Promise<string> {
  const subscribe = frameSubscribers.get(readFrame);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frame = readFrame();
    if (predicate(frame)) {
      return frame;
    }
    await act(async () => {
      await new Promise<void>((resolve) => {
        let settled = false;
        let unsubscribe: (() => void) | undefined;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsubscribe?.();
          resolve();
        };
        const timer = setTimeout(finish, 5);
        unsubscribe = subscribe?.(finish);
      });
    });
  }
  const last = readFrame();
  if (predicate(last)) return last;
  throw new Error(`Timed out waiting for frame condition. Last frame:\n${last}`);
}

export interface RenderedTty {
  stdin: PassThrough & NodeJS.ReadStream;
  getLastFrame: () => string;
  getLastRawFrame: () => string;
  rerender: (node: React.ReactElement) => void;
  resize: (columns: number, rows: number) => Promise<void>;
  unmount: () => Promise<void>;
}

export async function renderTty(
  element: React.ReactElement,
  { columns = 80, rows = 24 }: { columns?: number; rows?: number } = {},
): Promise<RenderedTty> {
  const stdout = Object.assign(new PassThrough(), {
    isTTY: true,
    columns,
    rows,
  });
  let lastFrame = "";
  let lastRawFrame = "";
  const frameListeners = new Set<() => void>();
  let resolveFirstFrame: (() => void) | null = null;
  const firstFramePromise = new Promise<void>((resolve) => {
    resolveFirstFrame = resolve;
  });
  stdout.on("data", (chunk: Buffer) => {
    const text = stripVTControlCharacters(chunk.toString());
    if (text.trim().length > 0) {
      lastFrame = text;
      lastRawFrame = chunk.toString();
      if (resolveFirstFrame) {
        const done = resolveFirstFrame;
        resolveFirstFrame = null;
        done();
      }
      for (const listener of [...frameListeners]) {
        listener();
      }
    }
  });
  const subscribeFrame = (listener: () => void): (() => void) => {
    frameListeners.add(listener);
    return () => {
      frameListeners.delete(listener);
    };
  };
  const getLastFrame = () => lastFrame;
  const getLastRawFrame = () => lastRawFrame;
  frameSubscribers.set(getLastFrame, subscribeFrame);
  frameSubscribers.set(getLastRawFrame, subscribeFrame);

  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  }) as unknown as PassThrough & NodeJS.ReadStream;

  let instance!: ReturnType<typeof inkRender>;
  await act(async () => {
    instance = inkRender(element, {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    if (!lastFrame) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 100);
        void firstFramePromise.then(finish);
      });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  return {
    stdin,
    getLastFrame,
    getLastRawFrame,
    rerender: (node) => instance.rerender(node),
    resize: async (nextColumns, nextRows) => {
      await act(async () => {
        Object.assign(stdout, { columns: nextColumns, rows: nextRows });
        stdout.emit("resize");
      });
    },
    unmount: async () => {
      await act(async () => {
        instance.unmount();
        await instance.waitUntilExit().catch(() => {});
      });
    },
  };
}

export const COLOR_SGR = /\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;
