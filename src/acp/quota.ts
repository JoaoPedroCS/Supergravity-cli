import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { compareSemver } from "./client.js";
import type { LocalConfigStore } from "../store/local-config.js";

export const MINIMUM_AGY_QUOTA_VERSION = "1.5.22";
export const QUOTA_TIMEOUT_MS = 30_000;
export const QUOTA_MAX_OUTPUT_BYTES = 1024 * 1024;
export const QUOTA_AUTO_REFRESH_MS = 5 * 60 * 1000;
export const QUOTA_POST_TURN_REFRESH_MS = 60 * 1000;
const KILL_GRACE_MS = 2000;

export type QuotaWindow = "5h" | "weekly" | string;
export interface QuotaBucket {
  id: string;
  name?: string;
  window: QuotaWindow;
  remainingFraction: number;
  usedFraction: number;
  usedPercent: number;
  resetTime: string | null;
}
export interface QuotaGroup {
  name: string;
  buckets: QuotaBucket[];
}
export interface QuotaSnapshot {
  groups: QuotaGroup[];
  fetchedAt: number;
}
export type QuotaErrorKind = "too_old" | "auth" | "timeout" | "error";
export interface QuotaViewState {
  enabled: boolean;
  loading: boolean;
  snapshot: QuotaSnapshot | null;
  error: QuotaErrorKind | null;
}
export type QuotaProbeResult =
  | { ok: true; snapshot: QuotaSnapshot }
  | { ok: false; error: QuotaErrorKind };

export interface ProbeAgyQuotaOptions {
  /** Detected agy version; below 1.5.22 short-circuits to `too_old`. */
  agyVersion?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  now?: () => number;
}

export interface QuotaManagerOptions {
  configStore: LocalConfigStore;
  agyVersion?: string;
  /** Test seam; defaults to `probeAgyQuota`. */
  probe?: (options: ProbeAgyQuotaOptions) => {
    promise: Promise<QuotaProbeResult>;
    abort: () => void;
  };
  now?: () => number;
  /** Persistent last-snapshot cache (inside Supergravity's own state dir). */
  cacheFilePath?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deriveWindow(id: string): string {
  if (/-5h$/i.test(id)) return "5h";
  if (/-weekly$/i.test(id)) return "weekly";
  return "unknown";
}

export function parseAgyUsageOutput(rawJson: string, now: number = Date.now()): QuotaSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.status !== "SUCCESS") return null;
  const command = parsed.command;
  if (!isRecord(command) || command.name !== "usage" || !isRecord(command.data)) return null;
  const rawGroups = command.data.groups;
  if (!Array.isArray(rawGroups)) return null;

  const groups: QuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!isRecord(rawGroup) || !Array.isArray(rawGroup.buckets)) continue;
    const buckets: QuotaBucket[] = [];
    for (const raw of rawGroup.buckets) {
      if (!isRecord(raw) || typeof raw.id !== "string") continue;
      const remaining = raw.remaining_fraction;
      if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
      const clamped = Math.min(1, Math.max(0, remaining));
      const usedFraction = 1 - clamped;
      const rt = raw.reset_time;
      const resetTime =
        typeof rt === "string" && Date.parse(rt) > 0 ? rt : null;
      const bucket: QuotaBucket = {
        id: raw.id,
        window: typeof raw.window === "string" ? raw.window : deriveWindow(raw.id),
        remainingFraction: clamped,
        usedFraction,
        usedPercent: Math.round(usedFraction * 100),
        resetTime,
      };
      if (typeof raw.name === "string") bucket.name = raw.name;
      buckets.push(bucket);
    }
    if (buckets.length > 0) {
      groups.push({
        name: typeof rawGroup.name === "string" ? rawGroup.name : "Quota",
        buckets,
      });
    }
  }
  return groups.length > 0 ? { groups, fetchedAt: now } : null;
}

const TOO_OLD_RE =
  /unexpected argument ["']?usage["']?|unknown (?:sub)?command ["']?usage["']?/i;
const AUTH_RE =
  /not (?:logged|signed) in|unauthenticated|login required|please (?:log|sign) in|\bauth(?:entication|orization)?\b/i;

export function probeAgyQuota(options: ProbeAgyQuotaOptions = {}): {
  promise: Promise<QuotaProbeResult>;
  abort: () => void;
} {
  const timeoutMs = options.timeoutMs ?? QUOTA_TIMEOUT_MS;
  const maxBytes = options.maxOutputBytes ?? QUOTA_MAX_OUTPUT_BYTES;
  const spawnFn = options.spawnImpl ?? spawn;
  const now = options.now ?? Date.now;

  if (
    options.agyVersion &&
    compareSemver(options.agyVersion, MINIMUM_AGY_QUOTA_VERSION) < 0
  ) {
    return {
      promise: Promise.resolve({ ok: false, error: "too_old" }),
      abort: () => {},
    };
  }

  let settle!: (result: QuotaProbeResult) => void;
  const promise = new Promise<QuotaProbeResult>((resolve) => {
    settle = resolve;
  });
  let settled = false;
  const finish = (result: QuotaProbeResult): void => {
    if (settled) return;
    settled = true;
    settle(result);
  };

  let child: ReturnType<typeof spawn>;
  try {
    child = spawnFn("agy", ["usage", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" },
    });
  } catch {
    return { promise: Promise.resolve({ ok: false, error: "error" }), abort: () => {} };
  }

  let exited = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const clearTimers = (): void => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (killTimer) clearTimeout(killTimer);
    timeoutTimer = undefined;
    killTimer = undefined;
  };

  const terminate = (): void => {
    if (exited || killTimer) return;
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    killTimer = setTimeout(() => {
      killTimer = undefined;
      if (exited) return;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, KILL_GRACE_MS);
    killTimer.unref?.();
  };

  const stop = (result: QuotaProbeResult): void => {
    finish(result);
    terminate();
  };

  timeoutTimer = setTimeout(() => stop({ ok: false, error: "timeout" }), timeoutMs);
  timeoutTimer.unref?.();

  let stdout = "";
  let stderr = "";
  let outBytes = 0;
  let errBytes = 0;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    outBytes += Buffer.byteLength(chunk);
    if (outBytes > maxBytes) return stop({ ok: false, error: "error" });
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    errBytes += Buffer.byteLength(chunk);
    if (errBytes > maxBytes) return stop({ ok: false, error: "error" });
    stderr += chunk.toString();
  });

  child.once("error", () => {
    exited = true;
    clearTimers();
    finish({ ok: false, error: "error" });
  });
  child.once("close", (code: number | null) => {
    exited = true;
    clearTimers();
    if (settled) return;
    const text = `${stderr}\n${stdout}`;
    if (code === 0) {
      const snapshot = parseAgyUsageOutput(stdout, now());
      return finish(snapshot ? { ok: true, snapshot } : { ok: false, error: "error" });
    }
    if (TOO_OLD_RE.test(text)) return finish({ ok: false, error: "too_old" });
    if (AUTH_RE.test(text)) return finish({ ok: false, error: "auth" });
    finish({ ok: false, error: "error" });
  });

  return { promise, abort: () => stop({ ok: false, error: "error" }) };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUnitFraction(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isValidCachedBucket(value: unknown): value is QuotaBucket {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.window === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    isUnitFraction(value.remainingFraction) &&
    isUnitFraction(value.usedFraction) &&
    isFiniteNumber(value.usedPercent) &&
    value.usedPercent >= 0 &&
    value.usedPercent <= 100 &&
    (value.resetTime === null || typeof value.resetTime === "string")
  );
}

/** Read the cached snapshot; missing, malformed or invalid content yields `null`. */
export function loadCachedQuotaSnapshot(filePath: string): QuotaSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { fetchedAt, groups } = parsed;
  if (!isFiniteNumber(fetchedAt) || fetchedAt <= 0) return null;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  for (const group of groups) {
    if (!isRecord(group) || typeof group.name !== "string") return null;
    if (
      !Array.isArray(group.buckets) ||
      group.buckets.length === 0 ||
      !group.buckets.every(isValidCachedBucket)
    ) {
      return null;
    }
  }
  return { fetchedAt, groups: groups as QuotaGroup[] };
}

/** Persist atomically (temp file + rename) with `0o700` dir and `0o600` file. */
export function saveCachedQuotaSnapshot(snapshot: QuotaSnapshot, filePath: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    dir,
    `.quota-cache.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );
  const { O_WRONLY, O_CREAT, O_EXCL } = fs.constants;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, O_WRONLY | O_CREAT | O_EXCL, 0o600);
    fs.writeSync(fd, `${JSON.stringify(snapshot)}\n`, null, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors if the temp file was never created or already moved.
    }
    throw error;
  }
}

export class QuotaManager {
  private readonly store: LocalConfigStore;
  private readonly agyVersion: string | undefined;
  private readonly probeFn: NonNullable<QuotaManagerOptions["probe"]>;
  private readonly now: () => number;
  private readonly cacheFilePath: string | undefined;
  private readonly listeners = new Set<() => void>();
  private state: QuotaViewState;
  private inFlight: Promise<QuotaViewState> | null = null;
  private abortInFlight: (() => void) | null = null;
  private timer: NodeJS.Timeout | undefined;
  private lastAttemptAt: number | null = null;
  private generation = 0;
  private disposed = false;

  constructor(options: QuotaManagerOptions) {
    this.store = options.configStore;
    this.agyVersion = options.agyVersion;
    this.probeFn = options.probe ?? probeAgyQuota;
    this.now = options.now ?? Date.now;
    this.cacheFilePath = options.cacheFilePath;
    const enabled = this.store.get().quotaEnabled;
    this.state = {
      enabled,
      loading: false,
      snapshot:
        enabled && this.cacheFilePath ? loadCachedQuotaSnapshot(this.cacheFilePath) : null,
      error: null,
    };
  }

  getState(): QuotaViewState {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private update(patch: Partial<QuotaViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private get blocked(): boolean {
    return this.disposed || !this.state.enabled || this.state.error === "too_old";
  }

  refresh(options: { force?: boolean } = {}): Promise<QuotaViewState> {
    if (this.blocked) return Promise.resolve(this.state);
    if (this.inFlight) return this.inFlight;
    if (
      !options.force &&
      this.lastAttemptAt !== null &&
      this.now() - this.lastAttemptAt < QUOTA_AUTO_REFRESH_MS
    ) {
      return Promise.resolve(this.state);
    }

    const generation = ++this.generation;
    this.lastAttemptAt = this.now();
    const probeOptions: ProbeAgyQuotaOptions = { now: this.now };
    if (this.agyVersion) probeOptions.agyVersion = this.agyVersion;
    const { promise, abort } = this.probeFn(probeOptions);
    this.abortInFlight = abort;
    this.update({ loading: true });

    const run = promise
      .catch((): QuotaProbeResult => ({ ok: false, error: "error" }))
      .then((result) => {
        if (generation === this.generation && !this.disposed) {
          this.inFlight = null;
          this.abortInFlight = null;
          if (result.ok) {
            if (this.cacheFilePath) {
              try {
                saveCachedQuotaSnapshot(result.snapshot, this.cacheFilePath);
              } catch {
                // Disk failures must never break quota state.
              }
            }
            this.update({ loading: false, snapshot: result.snapshot, error: null });
          } else {
            this.update({ loading: false, error: result.error });
            if (result.error === "too_old") this.stopTimer();
          }
        }
        return this.state;
      });
    this.inFlight = run;
    return run;
  }

  notifyTurnCompleted(): void {
    this.refreshWithFloor();
  }

  /** Background probe: forced past the 5-min cache but never within 1 min of the last attempt. */
  private refreshWithFloor(): void {
    if (this.blocked || this.inFlight) return;
    if (
      this.lastAttemptAt !== null &&
      this.now() - this.lastAttemptAt < QUOTA_POST_TURN_REFRESH_MS
    ) {
      return;
    }
    void this.refresh({ force: true });
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.store.setQuotaEnabled(enabled);
    if (!enabled) {
      this.stopTimer();
      this.cancelInFlight();
      this.update({ enabled: false, loading: false });
      return;
    }
    this.update({ enabled: true });
    this.start();
  }

  start(): void {
    if (this.blocked || this.timer) return;
    this.timer = setInterval(() => this.refreshWithFloor(), QUOTA_AUTO_REFRESH_MS);
    this.timer.unref?.();
    this.refreshWithFloor();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stopTimer();
    this.cancelInFlight();
    this.disposed = true;
    this.listeners.clear();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private cancelInFlight(): void {
    this.generation += 1;
    const abort = this.abortInFlight;
    this.abortInFlight = null;
    this.inFlight = null;
    try {
      abort?.();
    } catch {
      // ignore
    }
  }
}
