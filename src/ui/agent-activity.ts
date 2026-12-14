import type { SessionState, TranscriptEntry } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";

export const WIDE_AGENTS_COLUMNS = 100;

export function rowText(value?: string): string {
  return cleanTranscriptText(value ?? "", { keepLayout: true })
    .replace(/\s+/g, " ")
    .trim();
}

function entryActivity(entry: TranscriptEntry): string {
  if (entry.hidden) return "";
  for (let i = entry.blocks.length - 1; i >= 0; i--) {
    const block = entry.blocks[i]!;
    switch (block.kind) {
      case "thought":
        return entry.timestamp === undefined ? "Thinking" : "Thought";
      case "text": {
        const text = rowText(block.text);
        if (text) return text;
        break;
      }
      case "tool_call": {
        const call = entry.toolCalls.find((c) => c.toolCallId === block.toolCallId);
        const title = rowText(call?.title) || rowText(call?.name);
        if (title) return title;
        break;
      }
      case "steps": {
        const step = block.steps.find((s) => s.status === "in_progress") ?? block.steps.at(-1);
        if (step) return rowText(step.title);
        break;
      }
    }
  }
  return rowText(entry.text);
}

export function latestActivity(session: SessionState): string {
  const permission = session.pendingPermission;
  const pending = rowText(permission?.title) || rowText(permission?.name) || rowText(session.errorMessage);
  if (pending) return pending;
  const step = session.taskSteps?.find((s) => s.status === "in_progress");
  const active =
    session.activeTurn && !session.activeTurn.hidden && (entryActivity(session.activeTurn) || rowText(step?.title));
  if (active) return active;
  for (let i = session.entries.length - 1; i >= 0; i--) {
    const activity = entryActivity(session.entries[i]!);
    if (activity) return activity;
  }
  return "";
}
