import { randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import path from "node:path";
import type { SessionState } from "../types/acp.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { resolveUserPath } from "../util/workspace-path.js";
import { entryText, visibleEntries, visibleOutput } from "./context-breakdown.js";
import type { SessionLocalMeta } from "./local-session-meta.js";

function capture(session: SessionState, meta?: SessionLocalMeta) {
  const clean = (text: string) => stripTerminalControls(text, { keepLayout: true });
  return {
    sessionId: clean(session.sessionId),
    title: clean(meta?.title ?? session.title ?? session.sessionId),
    cwd: clean(session.cwd),
    model: clean(session.modelId),
    entries: visibleEntries(session).map((entry) => ({
      role: entry.role,
      timestamp: entry.timestamp,
      text: clean(entryText(entry)),
      thoughts: entry.blocks.flatMap((b) => (b.kind === "thought" ? [clean(b.text)] : [])),
      tools: entry.toolCalls.map((tool) => ({
        name: clean(tool.name),
        title: clean(tool.title),
        status: tool.status,
        command: tool.command && clean(tool.command),
        output: clean(visibleOutput(tool)),
        diffs: tool.diffs?.map((d) => ({
          path: clean(d.path),
          oldText: d.oldText === null ? null : clean(d.oldText),
          newText: clean(d.newText),
        })),
      })),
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
    for (const thought of entry.thoughts) lines.push("### Thought", thought);
    if (entry.text) lines.push(entry.text);
    for (const tool of entry.tools) {
      lines.push("### " + tool.name + " (" + tool.status + ")");
      if (tool.title !== tool.name) lines.push(tool.title);
      if (tool.command) lines.push(tool.command);
      if (tool.output) lines.push(tool.output);
      for (const diff of tool.diffs ?? [])
        lines.push("#### " + diff.path, "Before", diff.oldText ?? "", "After", diff.newText);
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
