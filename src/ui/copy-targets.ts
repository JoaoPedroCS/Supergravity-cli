import type { TranscriptEntry } from "../types/acp.js";
import { scanFences } from "./chat-markdown.js";
import { collapseWhitespace } from "./slash-menu-layout.js";
import { stripTerminalControls } from "../util/terminal-text.js";

export interface CopyTarget {
  id: string;
  kind: "response" | "code";
  label: string;
  preview: string;
  text: string;
}

const DEFAULT_MAX_RECENT_REPLIES = 5;

/** Clipboard writer: resolves `true` when only OSC 52 was sent, so delivery is unconfirmed. */
export type ClipboardTextWriter = (text: string) => Promise<boolean | void>;

/** The notice after a copy: OSC 52 alone cannot confirm the terminal took the text. */
export function copyNotice(osc52Only: boolean | void, copied: string): string {
  return osc52Only === true ? "Sent to terminal clipboard (OSC 52)" : copied;
}

function formatPreview(text: string): string {
  return collapseWhitespace(stripTerminalControls(text.slice(0, 4096), { keepLayout: true })).slice(0, 256);
}

/**
 * Extract copyable targets from the transcript in reverse chronological order:
 * the newest assistant response, its fenced code blocks, then older recent replies.
 */
export function extractCopyTargets(
  entries: readonly TranscriptEntry[],
  maxRecentReplies = DEFAULT_MAX_RECENT_REPLIES,
): CopyTarget[] {
  const limit = Math.max(0, Math.floor(maxRecentReplies));
  if (limit === 0) {
    return [];
  }

  const recentReplies: TranscriptEntry[] = [];
  for (let i = entries.length - 1; i >= 0 && recentReplies.length < limit; i -= 1) {
    const entry = entries[i]!;
    if (!entry.hidden && entry.role === "assistant" && entry.text.trim().length > 0) {
      recentReplies.push(entry);
    }
  }

  const newest = recentReplies[0];
  if (!newest) {
    return [];
  }

  const targets: CopyTarget[] = [
    {
      id: `response-${newest.id}`,
      kind: "response",
      label: "Last response",
      preview: formatPreview(newest.text),
      text: newest.text,
    },
  ];

  let codeIndex = 0;
  for (const segment of scanFences(newest.text)) {
    if (segment.kind !== "code") continue;
    codeIndex += 1;
    const body = segment.lines.join("\n");
    const lang = stripTerminalControls(segment.lang).trim();
    targets.push({
      id: `code-${newest.id}-${codeIndex}`,
      kind: "code",
      label: lang
        ? `Code block #${codeIndex} (${lang})`
        : `Code block #${codeIndex}`,
      preview: formatPreview(body),
      text: body,
    });
  }

  for (let i = 1; i < recentReplies.length; i += 1) {
    const reply = recentReplies[i]!;
    targets.push({
      id: `response-${reply.id}`,
      kind: "response",
      label: `Previous reply #${i + 1}`,
      preview: formatPreview(reply.text),
      text: reply.text,
    });
  }

  return targets;
}
