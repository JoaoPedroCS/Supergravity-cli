import { describe, expect, it } from "vitest";
import type { TranscriptEntry } from "../../src/types/acp.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";

function entry(
  id: string,
  role: TranscriptEntry["role"],
  text: string,
): TranscriptEntry {
  return { id, role, text, toolCalls: [], blocks: [] };
}

describe("extractCopyTargets", () => {
  it("returns [] for an empty transcript or one without assistant text", () => {
    expect(extractCopyTargets([])).toEqual([]);
    expect(extractCopyTargets([entry("u1", "user", "hello"), entry("a1", "assistant", "   ")])).toEqual([]);
  });

  it("returns 1 target for a single plain assistant reply", () => {
    const targets = extractCopyTargets([
      entry("u1", "user", "hi"),
      entry("a1", "assistant", "Hello there!"),
    ]);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      kind: "response",
      label: "Last response",
      text: "Hello there!",
    });
  });

  it("extracts full response and fenced code blocks with stripped delimiters", () => {
    const markdown = [
      "Here are two snippets:",
      "```ts",
      "const a = 1;",
      "console.log(a);",
      "```",
      "And bash:",
      "```bash",
      "echo hi",
      "```",
    ].join("\n");

    const targets = extractCopyTargets([entry("a1", "assistant", markdown)]);
    expect(targets.map((t) => ({ kind: t.kind, label: t.label, text: t.text }))).toEqual([
      { kind: "response", label: "Last response", text: markdown },
      { kind: "code", label: "Code block #1 (ts)", text: "const a = 1;\nconsole.log(a);" },
      { kind: "code", label: "Code block #2 (bash)", text: "echo hi" },
    ]);
  });

  it("lists newest response, its code blocks, then previous replies up to maxRecentReplies", () => {
    const entries = [
      entry("a1", "assistant", "oldest"),
      entry("a2", "assistant", "second"),
      entry("a3", "assistant", "third"),
      entry("a4", "assistant", "newest\n```\nplain\n```"),
    ];
    const targets = extractCopyTargets(entries, 3);
    expect(targets.map((t) => [t.kind, t.label, t.text])).toEqual([
      ["response", "Last response", "newest\n```\nplain\n```"],
      ["code", "Code block #1", "plain"],
      ["response", "Previous reply #2", "third"],
      ["response", "Previous reply #3", "second"],
    ]);
  });
});
