import {
  asBuilderSessionId,
  asPlannerSessionId,
  requireAbsolutePath,
  requireSessionId,
  requireSlotId,
  requireTaskId,
  requireWorkspaceRoot,
  type AbsolutePath,
  type BuilderSessionId,
  type PlannerSessionId,
  type SessionId,
  type SlotId,
  type TaskId,
  type WorkspaceRoot,
} from "../../src/domain/ids.js";

export const sid = (raw: string): SessionId => requireSessionId(raw, "test sessionId");
export const plannerSid = (raw: string): PlannerSessionId =>
  asPlannerSessionId(requireSessionId(raw, "test plannerSessionId"), "planner");
export const builderSid = (raw: string): BuilderSessionId =>
  asBuilderSessionId(requireSessionId(raw, "test builderSessionId"), "builder");
export const tid = (raw: string): TaskId => requireTaskId(raw, "test taskId");
export const slotId = (raw: string): SlotId => requireSlotId(raw, "test slotId");
export const absPath = (raw: string, platform?: NodeJS.Platform): AbsolutePath =>
  requireAbsolutePath(raw, "test absolute path", platform);
export const wsRoot = (raw: string, platform?: NodeJS.Platform): WorkspaceRoot =>
  requireWorkspaceRoot(raw, "test workspace root", platform);
