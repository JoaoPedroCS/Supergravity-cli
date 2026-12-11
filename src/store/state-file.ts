import path from "node:path";
import { errorMessage } from "../util/guards.js";

type WriteErrorListener = (message: string) => void;

const listeners = new Set<WriteErrorListener>();
/** A failure from before anyone listened (startup), kept for the first listener. */
let unreported: string | null = null;

/** Hear about state files that could not be saved: once per file until it saves again. */
export function onStateWriteError(listener: WriteErrorListener): () => void {
  listeners.add(listener);
  if (unreported !== null) {
    const message = unreported;
    unreported = null;
    listener(message);
  }
  return () => {
    listeners.delete(listener);
  };
}

function report(message: string): void {
  if (listeners.size === 0) {
    unreported = message;
    return;
  }
  for (const listener of listeners) listener(message);
}

export interface StateFile<T> {
  /** The file's content, or the value that could not be written to it yet. */
  read(): T;
  /** Save, or keep the value in memory and report it: a full disk must not stop a prompt. */
  write(value: T): void;
}

/**
 * Best-effort persistence for state the user did not ask to save right now (history,
 * session settings, open sessions). Each write retries whatever is still unsaved.
 */
export function createStateFile<T>(
  filePath: string,
  load: (filePath: string) => T,
  save: (value: T, filePath: string) => void,
): StateFile<T> {
  let unsaved: { value: T } | null = null;
  return {
    read: () => (unsaved ? unsaved.value : load(filePath)),
    write(value) {
      try {
        save(value, filePath);
        unsaved = null;
      } catch (error) {
        const first = unsaved === null;
        unsaved = { value };
        if (first) {
          report(
            `Couldn't save ${path.basename(filePath)}, so its changes last only until sgy exits: ${errorMessage(error)}`,
          );
        }
      }
    },
  };
}
