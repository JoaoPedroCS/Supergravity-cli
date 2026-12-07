import type { ChildProcess } from "node:child_process";
import {
  methods,
  type AnyMessage,
  type ClientConnection,
  type Stream,
} from "@agentclientprotocol/sdk/unstable";
import type { DebugLogger } from "./debug-log.js";
import { isRecord } from "../util/guards.js";

export const SESSION_UPDATE_INTERNAL_METHOD = "_supergravity/session_update";
const MAX_STDERR_CHARS = 4096;

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Send SIGTERM, then SIGKILL if the process is still alive after `graceMs`.
 * Resolves once the process has exited (or right after SIGKILL).
 */
export async function terminateChild(child: ChildProcess, graceMs: number): Promise<void> {
  if (hasExited(child)) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  try {
    child.kill("SIGTERM");
  } catch {
    // Already gone.
  }
  const result = await Promise.race([
    exited.then(() => "exited" as const),
    delay(graceMs).then(() => "timeout" as const),
  ]);
  if (result === "timeout" && !hasExited(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

export function appendTail(
  current: string,
  chunk: unknown,
  maxChars: number = MAX_STDERR_CHARS,
): string {
  const next = `${current}${String(chunk)}`;
  return next.length <= maxChars ? next : next.slice(next.length - maxChars);
}

export function createLoggedStream(base: Stream, debugLogger: DebugLogger): Stream {
  const safeLog = (direction: "in" | "out", payload: AnyMessage) => {
    try {
      debugLogger.log(direction, payload);
    } catch {
      // Never allow debug logging failures to interrupt ACP traffic.
    }
  };

  const readable = base.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        safeLog("in", message);
        // Rewrite incoming session/update to an internal method so ClientApp's
        // built-in SessionUpdateRouter does not reject or drop valid-for-store
        // payloads (e.g. missing tool_call.title or modeId) via strict Zod parsing
        // while preserving Connection's per-task FIFO dispatch ordering.
        if (
          isRecord(message) &&
          !("id" in message) &&
          message.method === methods.client.session.update
        ) {
          controller.enqueue({
            ...message,
            method: SESSION_UPDATE_INTERNAL_METHOD,
          } as AnyMessage);
          return;
        }
        controller.enqueue(message);
      },
    }),
  );

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      safeLog("out", message);
      const writer = base.writable.getWriter();
      try {
        await writer.write(message);
      } finally {
        writer.releaseLock();
      }
    },
    async close() {
      await base.writable.close();
    },
    async abort(reason) {
      await base.writable.abort(reason);
    },
  });

  return { readable, writable };
}

export function teardownChildAndConnection(
  child: ChildProcess | null,
  conn: ClientConnection | null,
  { kill = true }: { kill?: boolean } = {},
): void {
  try {
    conn?.close();
  } catch {
    // Ignore connection close errors during teardown.
  }
  if (!child) {
    return;
  }
  try {
    child.stdin?.end();
  } catch {
    // Ignore stdin close errors during teardown.
  }
  if (kill && !child.killed && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore kill errors if process already exited.
    }
  }
}
