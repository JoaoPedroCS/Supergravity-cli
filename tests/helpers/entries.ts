import type { TranscriptEntry, TurnBlock } from "../../src/types/acp.js";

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
