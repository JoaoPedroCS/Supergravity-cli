import { randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import path from "node:path";
import type { SessionState, ToolCallRecord, TranscriptEntry } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { resolveUserPath } from "../util/workspace-path.js";
import { visibleEntries } from "./context-breakdown.js";
import type { SessionLocalMeta } from "./local-session-meta.js";
import { COMMAND_LOSS_TEXT, OUTPUT_LOSS_TEXT, toolCallOutputSource } from "./tool-call-model.js";

const clean = (text: string) => stripTerminalControls(text, { keepLayout: true });

function retained(text: string, cut: number | undefined, marker: string) {
  return cut === undefined ? clean(text) : [clean(text.slice(0, cut)), marker, clean(text.slice(cut))].join("\n");
}

function captureTool(tool: ToolCallRecord) {
  const output = toolCallOutputSource(tool);
  return {
    kind: "tool_call" as const,
    name: clean(tool.name),
    title: clean(tool.title),
    status: tool.status,
    command: tool.command !== undefined ? retained(tool.command, tool.commandCut, COMMAND_LOSS_TEXT) : undefined,
    output: output && retained(output.text, output.cut, OUTPUT_LOSS_TEXT),
    diffs: tool.diffs?.map((d) => ({
      path: clean(d.path),
      pathTruncated: d.pathTruncated,
      oldText: d.oldText === null ? null : clean(d.oldText),
      newText: clean(d.newText),
      precomputed: d.precomputed && {
        ...d.precomputed,
        ops: d.precomputed.ops.map((op) => ({ ...op, line: clean(op.line) })),
      },
    })),
  };
}

function captureBlocks(entry: TranscriptEntry) {
  const tools = new Map(entry.toolCalls.map((tool) => [tool.toolCallId, tool]));
  const blocks: Array<{ kind: "text" | "thought"; text: string } | ReturnType<typeof captureTool>> = [];
  if (entry.text && !entry.blocks.some((block) => block.kind === "text"))
    blocks.push({ kind: "text", text: clean(entry.text) });
  for (const block of entry.blocks) {
    if (block.kind === "text" || block.kind === "thought") blocks.push({ kind: block.kind, text: clean(block.text) });
    if (block.kind === "tool_call") {
      const tool = tools.get(block.toolCallId);
      if (tool) {
        blocks.push(captureTool(tool));
        tools.delete(block.toolCallId);
      }
    }
  }
  for (const tool of tools.values()) blocks.push(captureTool(tool));
  return blocks;
}

function capture(session: SessionState, meta?: SessionLocalMeta) {
  return {
    sessionId: clean(session.sessionId),
    title: clean(meta?.title ?? session.title ?? session.sessionId),
    cwd: clean(session.cwd),
    model: clean(session.modelId),
    entries: visibleEntries(session).map((entry) => ({
      role: entry.role,
      timestamp: entry.timestamp,
      blocks: captureBlocks(entry),
    })),
    usage: { context: session.contextUsage, lastTurn: session.turnUsage, total: session.sessionUsage },
  };
}

export function exportTranscriptJson(session: SessionState, meta?: SessionLocalMeta) {
  return JSON.stringify(capture(session, meta), null, 2) + "\n";
}

export function exportTranscriptMarkdown(session: SessionState, meta?: SessionLocalMeta) {
  const data = capture(session, meta);
  const lines = ["# " + data.title, data.sessionId + " · " + data.cwd + " · " + data.model];
  for (const entry of data.entries) {
    lines.push("## " + entry.role);
    for (const block of entry.blocks) {
      if (block.kind !== "tool_call") {
        if (block.kind === "thought") lines.push("### Thought");
        lines.push(block.text);
        continue;
      }
      const tool = block;
      lines.push("### " + tool.name + " (" + tool.status + ")");
      if (tool.title !== tool.name) lines.push(tool.title);
      if (tool.command) lines.push(tool.command);
      if (tool.output) lines.push(tool.output);
      for (const diff of tool.diffs ?? []) {
        lines.push("#### " + diff.path + (diff.pathTruncated ? " (path truncated)" : ""));
        if (diff.precomputed) {
          const { ops, omittedOps } = diff.precomputed;
          lines.push(ops.map((op) => op.op + " " + op.line).join("\n"));
          if (omittedOps) lines.push(`… ${omittedOps} more diff lines were not kept`);
        } else lines.push("Before", diff.oldText ?? "", "After", diff.newText);
      }
    }
  }
  lines.push("## Usage", JSON.stringify(data.usage, null, 2));
  return lines.join("\n\n") + "\n";
}

export function exportTranscriptHtml(session: SessionState, meta?: SessionLocalMeta) {
  const text = exportTranscriptMarkdown(session, meta)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return (
    '<!doctype html><meta charset="utf-8"><title>Supergravity transcript</title><pre style="white-space:pre-wrap">' +
    text +
    "</pre>"
  );
}

const formats = { md: exportTranscriptMarkdown, json: exportTranscriptJson, html: exportTranscriptHtml };
export async function writeTranscript(
  session: SessionState,
  meta: SessionLocalMeta | undefined,
  format: keyof typeof formats,
  requested?: string,
) {
  const short = session.sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 12);
  const file = resolveUserPath(requested || `sgy-export-${short}.${format}`, session.cwd);
  const body = formats[format](session, meta);
  const temp = path.join(path.dirname(file), ".sgy-" + randomUUID() + ".tmp");
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
    await link(temp, file);
    return file;
  } finally {
    await unlink(temp);
  }
}
