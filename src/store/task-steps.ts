import type { SessionState, TaskStep, ToolCallRecord } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { cleanTranscriptText } from "../util/terminal-text.js";

function mapStatus(status: unknown): TaskStep["status"] {
  if (status === "done" || status === "completed") return "done";
  if (status === "in_progress") return "in_progress";
  if (status === "failed") return "failed";
  if (status === "skipped") return "skipped";
  if (status === "cancelled") return "cancelled";
  return "pending";
}

export function parseStepList(raw: unknown, titleKey: string): TaskStep[] | null {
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

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

function capStepText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return Buffer.from(text.slice(0, end), "utf16le").toString("utf16le");
}

export function sanitizeSteps(steps: TaskStep[] | null, maxTextChars?: number): TaskStep[] | null {
  return (
    steps?.map((step) => {
      const title = cleanTranscriptText(step.title, { scope: "prose" });
      const description =
        step.description !== undefined
          ? cleanTranscriptText(step.description, { keepLayout: true, scope: "prose" })
          : undefined;
      return {
        ...step,
        title: maxTextChars !== undefined ? capStepText(title, maxTextChars) : title,
        ...(description !== undefined
          ? { description: maxTextChars !== undefined ? capStepText(description, maxTextChars) : description }
          : {}),
      };
    }) ?? null
  );
}

export function extractSteps(toolCall: ToolCallRecord, raw: Record<string, unknown>): TaskStep[] | null {
  if (toolCall.name !== "update_steps") return null;
  if (isRecord(raw.args) && Array.isArray(raw.args.steps)) {
    return parseStepList(raw.args.steps, "title");
  }
  if (isRecord(raw.rawInput) && Array.isArray(raw.rawInput.steps)) {
    return parseStepList(raw.rawInput.steps, "title");
  }
  if (toolCall.steps !== undefined) {
    return toolCall.steps;
  }
  if (isRecord(toolCall.rawInput) && toolCall.rawInput !== raw.rawInput && Array.isArray(toolCall.rawInput.steps)) {
    return parseStepList(toolCall.rawInput.steps, "title");
  }
  return null;
}

export function stepsFromPlanEntries(entries: unknown): TaskStep[] | null {
  return parseStepList(entries, "content");
}

export function stepProgress(steps: TaskStep[]): { done: number; total: number } {
  let done = 0;
  for (const step of steps) {
    if (step.status === "done") done += 1;
  }
  return { done, total: steps.length };
}

export function freezeTaskSteps(session: SessionState): SessionState {
  if (!session.taskSteps) return session;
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
