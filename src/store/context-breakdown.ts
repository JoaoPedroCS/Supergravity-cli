import type { SessionState, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";

type Transcript = Pick<SessionState, "entries" | "activeTurn">;

export function visibleEntries({ entries, activeTurn }: Transcript) {
  const visible = entries.filter((entry) => !entry.hidden && entry.id !== activeTurn?.id);
  if (activeTurn && !activeTurn.hidden) visible.push(activeTurn);
  return visible;
}

export function entryText(entry: TranscriptEntry) {
  return entry.text || entry.blocks.map((block) => (block.kind === "text" ? block.text : "")).join("");
}

export function visibleOutput(tool: ToolCallRecord) {
  return tool.outputText?.trim() ? tool.outputText : (tool.resultText ?? "");
}

export function contextBreakdown(session: Transcript) {
  const counts = { prompt: 0, reply: 0, thought: 0, tool: 0, diff: 0 };
  const length = (text: string) => stripTerminalControls(text, { keepLayout: true }).length;
  for (const entry of visibleEntries(session)) {
    if (entry.role === "user") counts.prompt += length(entryText(entry));
    if (entry.role === "assistant") counts.reply += length(entryText(entry));
    for (const block of entry.blocks) if (block.kind === "thought") counts.thought += length(block.text);
    for (const tool of entry.toolCalls) {
      counts.tool += length(visibleOutput(tool));
      for (const diff of tool.diffs ?? []) counts.diff += length(diff.oldText ?? "") + length(diff.newText);
    }
  }
  return counts;
}

export function formatContextBreakdown(session: Transcript) {
  const counts = contextBreakdown(session);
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
