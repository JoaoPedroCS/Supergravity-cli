/**
 * Internal errors that must not end the app (an unhandled promise rejection): the CLI
 * reports them here, the App shows them as a banner. No React or Ink imports, so the
 * CLI can create the channel before it loads either.
 */
import { stripTerminalControls } from "../../util/terminal-text.js";

export interface InternalErrorChannel {
  /** Queue a message for the UI. A repeat within five seconds is dropped. */
  report(message: string): void;
  /**
   * Receive messages. Reports made before the first subscriber arrive in one call; later
   * ones arrive one at a time. Returns an unsubscribe function.
   */
  subscribe(listener: (messages: readonly string[]) => void): () => void;
  /** A secret that never reaches the UI (the bridge token). */
  redact(secret: string): void;
}

export interface InternalErrorChannelOptions {
  now?: () => number;
}

const MAX_PENDING = 5;
const REPEAT_WINDOW_MS = 5_000;
const MAX_RECENT = 32;
const MAX_MESSAGE_CHARS = 200;
const REDACTED = "[redacted]";

/** A rejection reason as text: the message for the banner and log, the stack for the log only. */
export function describeRejection(reason: unknown): { message: string; stack?: string } {
  try {
    if (reason instanceof Error) {
      const name = typeof reason.name === "string" && reason.name !== "Error" ? `${reason.name}: ` : "";
      const message = `${name}${String(reason.message)}`;
      return typeof reason.stack === "string" ? { message, stack: reason.stack } : { message };
    }
    if (typeof reason === "string") return { message: reason };
    if (reason === undefined) return { message: "undefined" };
    if (typeof reason === "object" && reason !== null && "message" in reason && typeof reason.message === "string") {
      const message = reason.message;
      return "stack" in reason && typeof reason.stack === "string" ? { message, stack: reason.stack } : { message };
    }
    const json = JSON.stringify(reason, (key, value) => key === "stack" ? undefined : value);
    if (typeof json === "string") return { message: json };
  } catch {
    // Fall through to String().
  }
  try {
    return { message: String(reason) };
  } catch {
    return { message: "unknown error" };
  }
}

export function createInternalErrorChannel(
  options: InternalErrorChannelOptions = {},
): InternalErrorChannel {
  const now = options.now ?? Date.now;
  const pending: string[] = [];
  const listeners = new Set<(messages: readonly string[]) => void>();
  const recent = new Map<string, number>();
  const secrets = new Set<string>();

  const sanitize = (message: string): string => {
    let text = message;
    for (const secret of secrets) text = text.replaceAll(secret, REDACTED);
    text = stripTerminalControls(text).replace(/\s+/g, " ").trim();
    for (const secret of secrets) text = text.replaceAll(secret, REDACTED);
    return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
  };

  const isRepeat = (text: string): boolean => {
    const at = now();
    for (const [key, seenAt] of recent) {
      if (at - seenAt >= REPEAT_WINDOW_MS) recent.delete(key);
    }
    if (recent.has(text)) return true;
    recent.set(text, at);
    if (recent.size > MAX_RECENT) recent.delete(recent.keys().next().value!);
    return false;
  };

  const deliver = (messages: readonly string[]): void => {
    for (const listener of [...listeners]) {
      try {
        listener(messages);
      } catch {
        // A failing listener must not turn a report into another rejection.
      }
    }
  };

  return {
    report(message) {
      // Only the first line: a stack never reaches the banner.
      const text = sanitize(String(message).split(/[\r\n]/, 1)[0] ?? "");
      if (text.length === 0 || isRepeat(text)) return;
      if (listeners.size === 0) {
        pending.push(text);
        if (pending.length > MAX_PENDING) pending.shift();
        return;
      }
      deliver([text]);
    },
    subscribe(listener) {
      listeners.add(listener);
      if (pending.length > 0) {
        const queued = pending.splice(0);
        try {
          listener(queued);
        } catch {
          // See deliver().
        }
      }
      return () => {
        listeners.delete(listener);
      };
    },
    redact(secret) {
      if (secret.length >= 16) secrets.add(secret);
    },
  };
}
