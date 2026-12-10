import type { OrchestratorManager } from "../acp/orchestrator.js";
import { resolveModelDisplayName, resolveModelSpec } from "../domain/models.js";
import type { OrchestratorConfig } from "../store/local-config.js";
import type { SessionStore } from "../store/session-store.js";
import type { AvailableModel, SessionState, SessionStatus } from "../types/acp.js";
import type { OrchestratorFooterStatus } from "./Footer.js";
import { formatRemainingTtl, type LiveBuilderItem } from "./SubagentStrip.js";

export function formatShortModelLabel(
  modelId: string | undefined,
  availableModels?: readonly AvailableModel[],
): string {
  if (!modelId) return "default";
  const spec = resolveModelSpec(modelId);
  if (spec.family !== "unknown") {
    return spec.tileLabel;
  }
  return availableModels && availableModels.length > 0
    ? resolveModelDisplayName(modelId, availableModels)
    : modelId;
}

export function formatShortEffort(effort: string | undefined): string | undefined {
  if (!effort) return undefined;
  return effort === "medium" ? "med" : effort;
}

export function formatModelWithEffort(
  modelId: string | undefined,
  effort: string | undefined,
  availableModels?: readonly AvailableModel[],
): string {
  const name = formatShortModelLabel(modelId, availableModels);
  const shortEffort = formatShortEffort(effort);
  return shortEffort ? `${name}(${shortEffort})` : name;
}

export function buildOrchestratorFooterStatus(options: {
  config: OrchestratorConfig | undefined;
  activeSession: SessionState | null;
  orchestrator: OrchestratorManager | undefined;
  store: SessionStore;
}): OrchestratorFooterStatus | undefined {
  const { config, activeSession, orchestrator, store } = options;
  if (!config?.enabled || !activeSession) {
    return undefined;
  }
  const plannerSessionId =
    activeSession.role === "builder" && activeSession.parentSessionId
      ? activeSession.parentSessionId
      : activeSession.sessionId;
  const plannerSession = store.getSession(plannerSessionId) ?? activeSession;
  const plannerModelId = config.planner.model ?? plannerSession.modelId;
  const plannerEffort = config.planner.effort ?? (plannerSession.thoughtLevel || undefined);
  const builderModelId = config.builder.model ?? plannerSession.modelId;
  const builderEffort = config.builder.effort ?? "medium";

  return {
    plannerLabel: formatModelWithEffort(
      plannerModelId,
      plannerEffort,
      plannerSession.availableModels,
    ),
    builderLabel: formatModelWithEffort(
      builderModelId,
      builderEffort,
      plannerSession.availableModels,
    ),
    activeBuilders: orchestrator ? orchestrator.getActiveBuilderCount() : 0,
    maxParallel: config.maxParallel,
    cacheStatus: orchestrator ? orchestrator.getPlannerCacheStatus(plannerSessionId) : "cold",
  };
}

export function buildLiveBuilders(options: {
  activeSession: SessionState | null;
  orchestrator: OrchestratorManager | undefined;
  store: SessionStore;
}): LiveBuilderItem[] {
  const { activeSession, orchestrator, store } = options;
  if (!activeSession || !orchestrator) {
    return [];
  }
  const records = orchestrator.getBuildersForParent(activeSession.sessionId);
  if (records.length === 0) {
    return [];
  }
  return records.map((record) => {
    const childSession = store.getSession(record.sessionId);
    const modelId = childSession?.modelId || record.modelId;
    const rawEffort = childSession?.thoughtLevel || record.effort || undefined;
    const effort = formatShortEffort(rawEffort);
    const modelLabel = formatShortModelLabel(
      modelId,
      childSession?.availableModels ?? activeSession.availableModels,
    );
    const status: SessionStatus =
      childSession?.status ?? (record.active ? "working" : "idle");
    const remainingSeconds = orchestrator.getBuilderWarmRemainingSeconds(record.sessionId);
    return {
      sessionId: record.sessionId,
      modelLabel,
      ...(effort ? { effort } : {}),
      status,
      active: record.active,
      cold: record.cold,
      remainingSeconds,
    };
  });
}

export function buildBuilderTtlMap(
  orchestrator: OrchestratorManager | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!orchestrator) {
    return map;
  }
  for (const record of orchestrator.getBuilders()) {
    const remainingSeconds = orchestrator.getBuilderWarmRemainingSeconds(record.sessionId);
    map[record.sessionId] = formatRemainingTtl(remainingSeconds, record.cold);
  }
  return map;
}
