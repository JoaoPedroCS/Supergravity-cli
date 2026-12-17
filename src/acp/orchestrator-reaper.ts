import { asBuilderSessionId, asPlannerSessionId, type BuilderSessionId, type PlannerSessionId } from "../domain/ids.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import { isSessionBusy } from "../store/session-transitions.js";
import type { PromptAttachments, SessionState } from "../types/acp.js";

export type PlannerCacheStatus = "warm" | "expiring" | "cold";

export interface ReaperBuilderRecord {
  sessionId: BuilderSessionId;
  parentSessionId: PlannerSessionId;
  lastActivityAt: number;
  cold: boolean;
  active: boolean;
}

export interface PlannerKeepaliveState {
  attempts: number;
  inFlight: boolean;
  lastAttemptAt?: number;
}

export interface SweepContext {
  store: SessionStore;
  builders: Map<BuilderSessionId, ReaperBuilderRecord>;
  keepaliveStates: Map<PlannerSessionId, PlannerKeepaliveState>;
  config: OrchestratorConfig;
  now: () => number;
  closeBuilderSession: (sessionId: BuilderSessionId) => Promise<void>;
  sendKeepalivePrompt: (sessionId: PlannerSessionId, text: string, attachments: PromptAttachments) => Promise<void>;
}

const SOFT_CUTOFF_MARGIN_SECONDS = 30;
const MIN_SOFT_CUTOFF_SECONDS = 30;
const EXPIRING_WINDOW_MS = 60_000;

export function computeSoftCutoffMs(config: OrchestratorConfig): number {
  return Math.max(MIN_SOFT_CUTOFF_SECONDS, config.builderIdleTtlSeconds - SOFT_CUTOFF_MARGIN_SECONDS) * 1000;
}

function isBuilderBusy(record: ReaperBuilderRecord, session: SessionState): boolean {
  return (
    record.active ||
    session.status === "thinking" ||
    session.status === "working" ||
    session.status === "waiting_approval" ||
    session.pendingPermission !== null
  );
}

function hasActiveChildBuilder(
  plannerSessionId: PlannerSessionId,
  builders: ReadonlyMap<BuilderSessionId, ReaperBuilderRecord>,
  store: SessionStore,
): boolean {
  for (const record of builders.values()) {
    if (record.parentSessionId !== plannerSessionId) continue;
    if (record.active) return true;
    const child = store.getSession(record.sessionId);
    if (child && (child.status === "thinking" || child.status === "working")) {
      return true;
    }
  }
  return false;
}

export function getPlannerCacheStatus(
  store: SessionStore,
  config: OrchestratorConfig,
  now: () => number,
  plannerSessionId: PlannerSessionId,
): PlannerCacheStatus {
  const session = store.getSession(plannerSessionId);
  if (!session || session.lastActivityAt === undefined) {
    return "cold";
  }
  const softCutoffMs = computeSoftCutoffMs(config);
  const idleMs = Math.max(0, now() - session.lastActivityAt);
  if (idleMs >= softCutoffMs) {
    return "cold";
  }
  if (idleMs >= Math.max(0, softCutoffMs - EXPIRING_WINDOW_MS)) {
    return "expiring";
  }
  return "warm";
}

export function getBuilderWarmRemainingSeconds(
  store: SessionStore,
  builders: ReadonlyMap<BuilderSessionId, ReaperBuilderRecord>,
  config: OrchestratorConfig,
  now: () => number,
  builderSessionId: BuilderSessionId,
): number {
  const record = builders.get(builderSessionId);
  if (!record || record.cold) {
    return 0;
  }
  const session = store.getSession(builderSessionId);
  if (
    session &&
    (asBuilderSessionId(session.sessionId, session.role) === null || session.parentSessionId !== record.parentSessionId)
  ) {
    return 0;
  }
  const lastActivityAt = Math.max(record.lastActivityAt, session?.lastActivityAt ?? 0);
  const remainingMs = computeSoftCutoffMs(config) - (now() - lastActivityAt);
  return Math.max(0, Math.floor(remainingMs / 1000));
}

export async function sweepBuildersAndKeepalive(ctx: SweepContext): Promise<void> {
  const { store, builders, keepaliveStates, config, now } = ctx;
  const currentTime = now();
  const softCutoffMs = computeSoftCutoffMs(config);
  const hardReapMs = config.builderIdleTtlSeconds * 1000;
  const activeSessionId = store.getActiveSessionId();

  const reapIds: BuilderSessionId[] = [];
  for (const record of [...builders.values()]) {
    const session = store.getSession(record.sessionId);
    if (!session || asBuilderSessionId(session.sessionId, session.role) === null) {
      builders.delete(record.sessionId);
      continue;
    }
    if (isBuilderBusy(record, session)) {
      continue;
    }
    const lastActivityAt = Math.max(record.lastActivityAt, session.lastActivityAt ?? 0);
    const idleMs = currentTime - lastActivityAt;
    if (idleMs >= hardReapMs && activeSessionId !== record.sessionId) {
      reapIds.push(record.sessionId);
    } else if (idleMs >= softCutoffMs) {
      record.cold = true;
    }
  }

  const tasks: Promise<void>[] = reapIds.map((id) => ctx.closeBuilderSession(id).catch(() => {}));

  const keepalive = config.plannerCacheKeepalive;
  if (config.enabled && keepalive.enabled && keepalive.maxPings > 0) {
    const intervalMs = keepalive.intervalSeconds * 1000;
    for (const session of store.listSessions()) {
      const plannerId = asPlannerSessionId(session.sessionId, session.role);
      if (plannerId === null) continue;
      if (isSessionBusy(session.status) || session.pendingPermission !== null) continue;
      if (!session.contextUsage || session.contextUsage.used < keepalive.minContextTokens) {
        continue;
      }
      if (keepalive.onlyWhileBuildersActive && !hasActiveChildBuilder(plannerId, builders, store)) {
        continue;
      }
      if (session.lastActivityAt === undefined || currentTime - session.lastActivityAt < intervalMs) {
        continue;
      }

      let state = keepaliveStates.get(plannerId);
      if (!state) {
        state = { attempts: 0, inFlight: false };
        keepaliveStates.set(plannerId, state);
      }
      if (
        state.inFlight ||
        state.attempts >= keepalive.maxPings ||
        (state.lastAttemptAt !== undefined && currentTime - state.lastAttemptAt < intervalMs)
      ) {
        continue;
      }

      const plannerState = state;
      plannerState.inFlight = true;
      plannerState.attempts += 1;
      plannerState.lastAttemptAt = currentTime;
      tasks.push(
        ctx
          .sendKeepalivePrompt(plannerId, ".", { internalKeepalive: true })
          .then(() => {
            const latest = store.getSession(plannerId);
            if (
              latest &&
              latest.status !== "interrupted" &&
              latest.lastStopReason !== undefined &&
              latest.lastStopReason !== "cancelled" &&
              latest.lastStopReason !== "error"
            ) {
              store.touchSessionActivity(plannerId, now());
            }
          })
          .catch(() => {})
          .finally(() => {
            plannerState.inFlight = false;
          }),
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}
