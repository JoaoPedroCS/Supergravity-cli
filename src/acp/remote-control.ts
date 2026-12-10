import { runAgyCommand } from "./agy-command.js";

const REMOTE_CONTROL_TIMEOUT_MS = 30_000;
const REMOTE_CONTROL_MAX_OUTPUT_BYTES = 64 * 1024;

const INSTANCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Strict allowlist for `--name`: no flags, whitespace or shell/cmd.exe metacharacters. */
export function isValidInstanceName(name: string): boolean {
  return INSTANCE_NAME_RE.test(name);
}

export interface RemoteControlStatus {
  state: "active" | "inactive" | "unknown";
  instanceName?: string;
  checkedAt: number;
}

/** Parse the plain-text output of `agy remote-control status`. */
export function parseRemoteControlStatus(stdout: string, now: number): RemoteControlStatus {
  let state: RemoteControlStatus["state"] = "unknown";
  let instanceName: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const daemon = /^\s*Daemon status:\s*(\S+)/i.exec(line);
    if (daemon?.[1]) {
      const word = daemon[1].toLowerCase().replace(/[.,;]+$/, "");
      state =
        word === "active" || word === "running"
          ? "active"
          : word === "inactive" || word === "stopped"
            ? "inactive"
            : "unknown";
      continue;
    }
    const name = /^\s*Instance name:\s*(.*?)\s*$/i.exec(line);
    if (name?.[1] && !/^not assigned/i.test(name[1])) {
      instanceName = name[1];
    }
  }
  return { state, ...(instanceName ? { instanceName } : {}), checkedAt: now };
}

export interface RemoteControl {
  status(): Promise<RemoteControlStatus>;
  start(opts: { name?: string; session?: boolean }): Promise<RemoteControlStatus>;
  stop(): Promise<RemoteControlStatus>;
  getLast(): RemoteControlStatus | null;
  /** Runs `status` unless one was attempted within `maxAgeMs`; never rejects. */
  refreshIfStale(maxAgeMs: number): Promise<void>;
  subscribe(fn: () => void): () => void;
  dispose?(): void;
}

export type RemoteControlRunner = RemoteControl & { dispose(): void };

export function createRemoteControl(deps: {
  run: typeof runAgyCommand;
  now?: () => number;
}): RemoteControlRunner {
  const now = deps.now ?? Date.now;
  let busy = false;
  let disposed = false;
  let activeAbort: (() => void) | null = null;
  let last: RemoteControlStatus | null = null;
  let lastAttemptAt: number | null = null;
  const listeners = new Set<() => void>();

  const publish = (status: RemoteControlStatus): RemoteControlStatus => {
    if (disposed) {
      return status;
    }
    last = status;
    for (const fn of [...listeners]) fn();
    return status;
  };

  const exec = async (args: string[]): Promise<string> => {
    if (disposed) {
      throw new Error("Remote control disposed");
    }
    const command = deps.run(["remote-control", ...args], {
      timeoutMs: REMOTE_CONTROL_TIMEOUT_MS,
      output: { maxBytes: REMOTE_CONTROL_MAX_OUTPUT_BYTES, onOverflow: "fail" },
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" },
    });
    activeAbort = command.abort;
    let result: Awaited<typeof command.promise>;
    try {
      result = await command.promise;
    } finally {
      if (activeAbort === command.abort) {
        activeAbort = null;
      }
    }
    switch (result.kind) {
      case "timeout":
        throw new Error("agy remote-control timed out");
      case "overflow":
        throw new Error("agy remote-control output was too large");
      case "spawn_error":
        throw new Error(
          result.error instanceof Error ? result.error.message : "Failed to run agy",
        );
      case "exit": {
        if (result.code !== 0) {
          const detail = (result.stderr || result.stdout).trim().split(/\r?\n/)[0];
          throw new Error(detail || `agy remote-control exited with code ${result.code}`);
        }
        return result.stdout;
      }
    }
  };

  const guarded = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (disposed) throw new Error("Remote control disposed");
    if (busy) throw new Error("Remote control is busy");
    busy = true;
    lastAttemptAt = now();
    try {
      return await fn();
    } finally {
      busy = false;
    }
  };

  const readStatus = async (): Promise<RemoteControlStatus> =>
    publish(parseRemoteControlStatus(await exec(["status"]), now()));

  const readStatusOrUnknown = async (): Promise<RemoteControlStatus> => {
    try {
      return await readStatus();
    } catch (error) {
      publish({ state: "unknown", checkedAt: now() });
      throw error;
    }
  };

  return {
    status: () => guarded(readStatus),
    start: (opts) =>
      guarded(async () => {
        const args = ["start"];
        if (opts.name !== undefined) {
          if (!isValidInstanceName(opts.name)) {
            throw new Error(
              "Invalid instance name: use 1-64 letters, digits, '.', '_' or '-' (starting with a letter or digit)",
            );
          }
          args.push("--name", opts.name);
        }
        if (opts.session) args.push("--session");
        await exec(args);
        return readStatusOrUnknown();
      }),
    stop: () =>
      guarded(async () => {
        await exec(["stop"]);
        return readStatusOrUnknown();
      }),
    getLast: () => last,
    async refreshIfStale(maxAgeMs) {
      if (disposed || busy || (lastAttemptAt !== null && now() - lastAttemptAt < maxAgeMs)) return;
      await guarded(readStatus).catch(() => {});
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const abort = activeAbort;
      activeAbort = null;
      try {
        abort?.();
      } catch {
        // ignore
      }
      listeners.clear();
    },
  };
}

/** Production instance bound to the real `runAgyCommand`. */
export function createDefaultRemoteControl(): RemoteControlRunner {
  return createRemoteControl({ run: runAgyCommand });
}
