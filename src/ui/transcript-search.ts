import { layoutMarkdownTable, tableLineText } from "./markdown-table.js";
import { toolCallOutcome } from "../store/tool-call-model.js";
import type { ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { isHiddenToolCall, userBubbleText } from "./ChatEntryView.js";
import {
  tableCellSegments,
  formatInlineLineText,
  splitMarkdownBlocks,
  stripTrailingNumberedChoices,
} from "./chat-markdown.js";
import { toolCallHeader } from "./ToolCallRow.js";
import { buildToolCallDocument } from "./tool-call-view.js";

export const SEARCH_SCOPES = ["text", "failures", "edits"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

interface SearchLine {
  part: "text" | "thought" | "tool" | "output" | "diff";
  block: string;
  toolCallId?: string;
  line: number;
  text: string;
  failed?: boolean;
  edited?: boolean;
}

export interface Match extends Pick<SearchLine, "part" | "block" | "toolCallId" | "line"> {
  entryId: string;
  entryIndex: number;
  key: string;
  needle: string;
  offset: number;
  occurrence: number;
}

interface SearchOptions {
  activeTurn?: TranscriptEntry | null;
  workspaceRoot?: string;
  hyperlinksEnabled?: boolean;
  cache?: SearchCache;
  width?: number;
}

function indexEntry(entry: TranscriptEntry, options: SearchOptions): SearchLine[] {
  const lines: SearchLine[] = [];
  const strip = entry.hideNumberedChoices;
  if (entry.role !== "assistant" && !entry.local) {
    const text =
      entry.role === "user"
        ? userBubbleText(entry.text, strip)
        : strip
          ? stripTrailingNumberedChoices(entry.text)
          : entry.text;
    return text
      .toLowerCase()
      .split(/\r?\n/)
      .map((text, line) => ({ part: "text", block: entry.role, text, line }));
  }

  const calls = new Map(entry.toolCalls.map((call) => [call.toolCallId, call]));
  function addCall(call: ToolCallRecord) {
    const toolCallId = call.toolCallId;
    calls.delete(toolCallId);
    if (isHiddenToolCall(call)) return;
    const meta = {
      toolCallId,
      block: "blk-tool-" + toolCallId,
      failed: toolCallOutcome(call) === "failed",
      edited: Boolean(call.diffs?.length),
    };
    const header = toolCallHeader(call, options.workspaceRoot);
    const title = [header.label, header.pathLabel].filter(Boolean).join(" ");
    lines.push({ ...meta, line: 0, part: "tool", text: title.toLowerCase() });
    const document = buildToolCallDocument(call, options.workspaceRoot);
    document.forEach(({ text, tone }, line) => {
      if (!text || (tone === "command" && title === text.slice(2))) return;
      const part =
        tone === "command" ? "tool" : tone === "plain" || tone === "error" || tone === "faint" ? "output" : "diff";
      lines.push({ ...meta, part, text: text.toLowerCase(), line });
    });
  }

  const lastText = entry.blocks.findLastIndex((b) => b.kind === "text");
  entry.blocks.forEach((b, index) => {
    if (b.kind === "tool_call") {
      const call = calls.get(b.toolCallId);
      if (call) addCall(call);
      return;
    }
    if (b.kind !== "text" && b.kind !== "thought") return;
    const block = "blk-" + b.kind + "-" + index;
    const text = strip && index === lastText ? stripTrailingNumberedChoices(b.text) : b.text;
    const segments =
      b.kind === "thought"
        ? [{ kind: "thought" as const, lines: text.trim().split(/\r?\n/) }]
        : splitMarkdownBlocks(text);
    let line = 0;
    for (const segment of segments) {
      if (segment.kind === "table") {
        const layout = layoutMarkdownTable(
          segment.headers,
          segment.alignments,
          segment.rows,
          Math.max(1, (options.width ?? 80) - 2),
          (cell) =>
            tableCellSegments(cell, {
              workspaceRoot: options.workspaceRoot,
              hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
            }),
        );
        for (const row of layout.lines)
          lines.push({ part: b.kind, block, line: line++, text: tableLineText(row).toLowerCase() });
        continue;
      }
      for (const raw of segment.lines) {
        const visible =
          segment.kind === "text"
            ? formatInlineLineText(raw, {
                workspaceRoot: options.workspaceRoot,
                hyperlinksEnabled: Boolean(options.hyperlinksEnabled),
              })
            : raw;
        lines.push({ part: b.kind, block, line: line++, text: visible.toLowerCase() });
      }
    }
  });
  for (const call of calls.values()) addCall(call);
  return lines;
}

export class SearchCache {
  private readonly docs = new Map<TranscriptEntry, { format: string; lines: SearchLine[]; size: number }>();
  private size = 0;

  read(entry: TranscriptEntry, options: SearchOptions): SearchLine[] {
    const format =
      (options.width ?? 80) + ":" + String(Boolean(options.hyperlinksEnabled)) + ":" + (options.workspaceRoot ?? "");
    const hit = this.docs.get(entry);
    if (hit) {
      this.docs.delete(entry);
      if (hit.format === format) {
        this.docs.set(entry, hit);
        return hit.lines;
      }
      this.size -= hit.size;
    }
    const lines = indexEntry(entry, options);
    const size = lines.reduce((n, line) => n + line.text.length + 64, 0);
    if (size > 4_000_000) return lines;
    this.docs.set(entry, { format, lines, size });
    this.size += size;
    while (this.docs.size > 256 || this.size > 4_000_000) {
      const oldest = this.docs.keys().next().value!;
      this.size -= this.docs.get(oldest)!.size;
      this.docs.delete(oldest);
    }
    return lines;
  }
}

export function findTranscriptMatches(
  entries: readonly TranscriptEntry[],
  query: string,
  scope: SearchScope,
  options: SearchOptions = {},
): Match[] {
  const phrase = query.trim().toLowerCase();
  if (!phrase && scope === "text") return [];
  const words = phrase.split(/\s+/);
  const hits: Match[] = [];
  const all = options.activeTurn ? [...entries, options.activeTurn] : entries;
  let entryIndex = -1;
  for (const entry of all) {
    if (entry.hidden) continue;
    entryIndex++;
    const lines = options.cache?.read(entry, options) ?? indexEntry(entry, options);
    let block = "";
    let occurrence = 0;
    for (const row of lines) {
      if ((scope === "failures" && !row.failed) || (scope === "edits" && !row.edited)) continue;
      if (block !== row.block) {
        block = row.block;
        occurrence = 0;
      }
      if (!phrase && occurrence > 0) continue;
      if (!words.every((word) => row.text.includes(word))) continue;
      const needle = row.text.includes(phrase) ? phrase : words[0]!;
      for (
        let offset = row.text.indexOf(needle);
        offset >= 0;
        offset = row.text.indexOf(needle, offset + needle.length)
      ) {
        const { part, line, toolCallId } = row;
        hits.push({
          key: JSON.stringify([entry.id, block, part, line, offset, occurrence]),
          entryId: entry.id,
          entryIndex,
          block,
          part,
          line,
          toolCallId,
          offset,
          needle,
          occurrence: occurrence++,
        });
        if (!needle) break;
      }
    }
  }
  return hits;
}
