import type { SessionState, TranscriptEntry } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { toolCallOutputSource } from "./tool-call-model.js";

type Transcript = Pick<SessionState, "entries" | "activeTurn">;

export function visibleEntries({ entries, activeTurn }: Transcript) {
  const visible = completedEntries(entries, activeTurn?.id);
  if (activeTurn && !activeTurn.hidden) visible.push(activeTurn);
  return visible;
}

export function entryText(entry: TranscriptEntry) {
  return entry.text || entry.blocks.map((block) => (block.kind === "text" ? block.text : "")).join("");
}

function completedEntries(entries: Transcript["entries"], activeId?: string) {
  return entries.filter((entry) => !entry.hidden && entry.id !== activeId);
}

export function contextBreakdown(
  { entries, activeTurn }: Transcript,
  completed = completedBreakdown(entries, activeTurn?.id),
) {
  const counts = countEntries(activeTurn && !activeTurn.hidden ? [activeTurn] : []);
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) counts[key] += completed[key];
  return counts;
}

export function completedBreakdown(entries: Transcript["entries"], activeId?: string) {
  return countEntries(completedEntries(entries, activeId));
}

function countEntries(entries: TranscriptEntry[]) {
  const counts = { prompt: 0, reply: 0, thought: 0, tool: 0, diff: 0 };
  const length = (text: string) => stripTerminalControls(text, { keepLayout: true }).length;
  for (const entry of entries) {
    if (entry.role === "user") counts.prompt += length(entryText(entry));
    if (entry.role === "assistant") counts.reply += length(entryText(entry));
    for (const block of entry.blocks) if (block.kind === "thought") counts.thought += length(block.text);
    for (const tool of entry.toolCalls) {
      counts.tool += length(toolCallOutputSource(tool)?.text ?? "");
      for (const diff of tool.diffs ?? []) {
        if (diff.precomputed) {
          for (const op of diff.precomputed.ops) counts.diff += length(op.line);
        } else counts.diff += length(diff.oldText ?? "") + length(diff.newText);
      }
    }
  }
  return counts;
}

export function formatContextBreakdown(session: Transcript, completed?: ReturnType<typeof completedBreakdown>) {
  const counts = contextBreakdown(session, completed);
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return (
    "Estimated text · " +
    (total
      ? Object.entries(counts)
          .map(([key, value]) => key + " " + Math.round((100 * value) / total) + "%")
          .join(" · ")
      : "empty")
  );
}
