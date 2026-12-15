import type { spawn } from "node:child_process";
import fs from "node:fs";
import { mergeEnv, runAgyCommand } from "./agy-command.js";
import { AUTH_TEXT_RE } from "./startup-errors.js";
import { writeFileAtomic } from "../store/atomic-file.js";
import { isRecord } from "../util/guards.js";
import { compareSemver } from "../util/semver.js";
import type { LocalConfigStore } from "../store/local-config.js";

export const MINIMUM_AGY_QUOTA_VERSION = "1.5.22";
export const QUOTA_TIMEOUT_MS = 30_000;
export const QUOTA_MAX_OUTPUT_BYTES = 1024 * 1024;
export const QUOTA_AUTO_REFRESH_MS = 5 * 60 * 1000;
export const QUOTA_POST_TURN_REFRESH_MS = 60 * 1000;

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
export type QuotaProbeResult = { ok: true; snapshot: QuotaSnapshot } | { ok: false; error: QuotaErrorKind };

export interface ProbeAgyQuotaOptions {
  /** Detected agy version; below 1.5.22 short-circuits to `too_old`. */
  agyVersion?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
  now?: () => number;
  /** Environment for spawning `agy usage --json` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

interface QuotaProbe {
  promise: Promise<QuotaProbeResult>;
  abort: () => void;
  child?: { terminated: Promise<void>; stopSync(): void };
}

export interface QuotaManagerOptions {
  configStore: LocalConfigStore;
  agyVersion?: string;
  /** Test seam; defaults to `probeAgyQuota`. */
  probe?: (options: ProbeAgyQuotaOptions) => QuotaProbe;
  now?: () => number;
  /** Persistent last-snapshot cache (inside Supergravity's own state dir). */
  cacheFilePath?: string;
  /** Environment for spawning `agy usage --json` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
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
      const resetTime = typeof rt === "string" && Date.parse(rt) > 0 ? rt : null;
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

const TOO_OLD_RE = /unexpected argument ["']?usage["']?|unknown (?:sub)?command ["']?usage["']?/i;

export function probeAgyQuota(options: ProbeAgyQuotaOptions = {}): QuotaProbe {
  const timeoutMs = options.timeoutMs ?? QUOTA_TIMEOUT_MS;
  const maxBytes = options.maxOutputBytes ?? QUOTA_MAX_OUTPUT_BYTES;
  const now = options.now ?? Date.now;

  if (options.agyVersion) {
    const cmp = compareSemver(options.agyVersion, MINIMUM_AGY_QUOTA_VERSION);
    if (cmp === null || cmp < 0) {
      return {
        promise: Promise.resolve({ ok: false, error: "too_old" }),
        abort: () => {},
      };
    }
  }

  const command = runAgyCommand(["usage", "--json"], {
    timeoutMs,
    output: { maxBytes, onOverflow: "fail" },
    env: mergeEnv(
      options.env ?? process.env,
      { AGY_CLI_DISABLE_AUTO_UPDATE: "true", BROWSER: "false" },
      process.platform,
    ),
    ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
  });

  const promise = command.promise.then((result): QuotaProbeResult => {
    if (result.kind === "timeout") return { ok: false, error: "timeout" };
    if (result.kind !== "exit") return { ok: false, error: "error" };
    if (result.code === 0) {
      const snapshot = parseAgyUsageOutput(result.stdout, now());
      return snapshot ? { ok: true, snapshot } : { ok: false, error: "error" };
    }
    const text = `${result.stderr}\n${result.stdout}`;
    if (TOO_OLD_RE.test(text)) return { ok: false, error: "too_old" };
    if (AUTH_TEXT_RE.test(text)) return { ok: false, error: "auth" };
    return { ok: false, error: "error" };
  });

  // Abort, overflow and timeout settle the result before the child finishes stopping.
  const terminated = command.promise.then((result) => {
    if (result.kind !== "exit") return command.stop();
  });
  return { promise, abort: command.abort, child: { terminated, stopSync: command.stopSync } };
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
    if (!Array.isArray(group.buckets) || group.buckets.length === 0 || !group.buckets.every(isValidCachedBucket)) {
      return null;
    }
  }
  return { fetchedAt, groups: groups as QuotaGroup[] };
}

/** Persist atomically (temp file + rename) with `0o700` dir and `0o600` file. */
export function saveCachedQuotaSnapshot(snapshot: QuotaSnapshot, filePath: string): void {
  writeFileAtomic(filePath, `${JSON.stringify(snapshot)}\n`);
}

export class QuotaManager {
  private readonly store: LocalConfigStore;
  private readonly agyVersion: string | undefined;
  private readonly probeFn: NonNullable<QuotaManagerOptions["probe"]>;
  private readonly now: () => number;
  private readonly cacheFilePath: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly listeners = new Set<() => void>();
  private state: QuotaViewState;
  private inFlight: Promise<QuotaViewState> | null = null;
  private readonly children = new Set<NonNullable<QuotaProbe["child"]>>();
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
    this.env = options.env;
    const enabled = this.store.get().quotaEnabled;
    this.state = {
      enabled,
      loading: false,
      snapshot: enabled && this.cacheFilePath ? loadCachedQuotaSnapshot(this.cacheFilePath) : null,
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

  refresh(optionsOrMinAge: { force?: boolean } | number = QUOTA_AUTO_REFRESH_MS): Promise<QuotaViewState> {
    if (this.blocked) return Promise.resolve(this.state);
    if (this.inFlight) return this.inFlight;
    const minAgeMs =
      typeof optionsOrMinAge === "number" ? optionsOrMinAge : optionsOrMinAge.force ? 0 : QUOTA_AUTO_REFRESH_MS;
    if (minAgeMs > 0 && this.lastAttemptAt !== null && this.now() - this.lastAttemptAt < minAgeMs) {
      return Promise.resolve(this.state);
    }

    const generation = ++this.generation;
    this.lastAttemptAt = this.now();
    const probeOptions: ProbeAgyQuotaOptions = { now: this.now };
    if (this.agyVersion) probeOptions.agyVersion = this.agyVersion;
    if (this.env) probeOptions.env = this.env;
    const { promise, abort, child } = this.probeFn(probeOptions);
    this.abortInFlight = abort;
    if (child) {
      this.children.add(child);
      const release = () => this.children.delete(child);
      void child.terminated.then(release, release);
    }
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
    void this.refresh(QUOTA_POST_TURN_REFRESH_MS);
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
    this.lastAttemptAt = null;
    this.update({ enabled: true });
    this.start();
  }

  start(): void {
    if (this.blocked || this.timer) return;
    this.timer = setInterval(() => void this.refresh(QUOTA_POST_TURN_REFRESH_MS), QUOTA_AUTO_REFRESH_MS);
    this.timer.unref?.();
    void this.refresh(QUOTA_POST_TURN_REFRESH_MS);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTimer();
    this.cancelInFlight();
    this.listeners.clear();
  }

  async waitForProbes(): Promise<void> {
    await Promise.allSettled([...this.children].map((child) => child.terminated));
  }

  stopProbesSync(): void {
    for (const child of this.children) child.stopSync();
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
