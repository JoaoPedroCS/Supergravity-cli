import type { SessionState, TaskStep, ToolCallRecord } from "../types/acp.js";
import { isRecord } from "../util/guards.js";

function mapStatus(status: unknown): TaskStep["status"] {
  if (status === "done" || status === "completed") return "done";
  if (status === "in_progress") return "in_progress";
  if (status === "failed") return "failed";
  if (status === "skipped") return "skipped";
  if (status === "cancelled") return "cancelled";
  return "pending";
}

function parseStepList(raw: unknown, titleKey: string): TaskStep[] | null {
  if (!Array.isArray(raw)) return null;
  const steps: TaskStep[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const title = item[titleKey];
    if (typeof title !== "string" || title.length === 0) continue;
    const step: TaskStep = { title, status: mapStatus(item.status) };
    if (typeof item.id === "string" && item.id.length > 0) step.id = item.id;
    if (typeof item.description === "string" && item.description.length > 0) {
      step.description = item.description;
    }
    steps.push(step);
  }
  return steps;
}

/** Steps of an agy `update_steps` call (`args.steps`, falling back to `rawInput.steps`). */
export function extractSteps(
  toolCall: ToolCallRecord,
  raw: Record<string, unknown>,
): TaskStep[] | null {
  if (toolCall.name !== "update_steps") return null;
  const sources: unknown[] = [raw.args, raw.rawInput, toolCall.rawInput];
  for (const src of sources) {
    if (isRecord(src) && Array.isArray(src.steps)) {
      return parseStepList(src.steps, "title");
    }
  }
  return null;
}

/** Steps of a standard ACP `plan` update (`entries[{content, status}]`). */
export function stepsFromPlanEntries(entries: unknown): TaskStep[] | null {
  return parseStepList(entries, "content");
}

export function stepProgress(steps: TaskStep[]): { done: number; total: number } {
  return { done: steps.filter((s) => s.status === "done").length, total: steps.length };
}

/**
 * Freeze the live checklist into the active assistant turn as a `steps` block and
 * clear `taskSteps`. Returns the same session when there is nothing to settle.
 */
export function freezeTaskSteps(session: SessionState): SessionState {
  if (session.taskSteps === null || session.taskSteps === undefined) return session;
  const steps = session.taskSteps;
  const turn = session.activeTurn;
  if (steps.length === 0 || !turn || turn.role !== "assistant") {
    return { ...session, taskSteps: null };
  }
  return {
    ...session,
    taskSteps: null,
    activeTurn: { ...turn, blocks: [...turn.blocks, { kind: "steps", steps }] },
  };
}
