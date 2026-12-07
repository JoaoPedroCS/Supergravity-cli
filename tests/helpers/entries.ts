import type { TranscriptEntry, TurnBlock } from "../../src/types/acp.js";

/**
 * Build an assistant `TranscriptEntry` from the legacy fixture shape. `blocks` are derived
 * from `thought`, `text` and `toolCalls` in that order unless `blocks` is given.
 */
export function assistantEntry(
  partial: Partial<TranscriptEntry> & { text?: string; thought?: string } = {},
): TranscriptEntry {
  const { thought, text = "", toolCalls = [], blocks, ...rest } = partial;
  const derived: TurnBlock[] = [];
  if (thought !== undefined && thought.length > 0) {
    derived.push({ kind: "thought", text: thought });
  }
  if (text.length > 0) {
    derived.push({ kind: "text", text });
  }
  for (const tc of toolCalls) {
    derived.push({ kind: "tool_call", toolCallId: tc.toolCallId });
  }
  return {
    id: "a1",
    role: "assistant",
    ...rest,
    text,
    toolCalls,
    blocks: blocks ?? derived,
  };
}
