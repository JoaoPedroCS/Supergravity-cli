/**
 * `/diff`: the rows of the file list and of one file's diff. No React here.
 */
import type { ChangedFile, DiffSide, FileDiff } from "../git/working-tree.js";
import { showControls, stripTerminalControls } from "../util/terminal-text.js";
import type { ViewLine } from "./tool-call-view.js";

const GROUPS: ReadonlyArray<{ side: DiffSide; title: string }> = [
  { side: "staged", title: "Staged" },
  { side: "unstaged", title: "Unstaged" },
  { side: "untracked", title: "Untracked" },
];

/** A file name as shown: hidden and control characters spelled out, never interpreted. */
export function displayPath(path: string): string {
  return showControls(path);
}

export type ListRow = { kind: "group"; title: string } | { kind: "file"; file: ChangedFile; index: number };

/** Files in display order (staged, unstaged, untracked), and the list rows with group titles. */
export function buildFileList(files: readonly ChangedFile[]): { ordered: ChangedFile[]; rows: ListRow[] } {
  const ordered: ChangedFile[] = [];
  const rows: ListRow[] = [];
  for (const group of GROUPS) {
    const inGroup = files.filter((f) => f.side === group.side);
    if (inGroup.length === 0) continue;
    rows.push({ kind: "group", title: `${group.title} (${inGroup.length})` });
    for (const file of inGroup) {
      rows.push({ kind: "file", file, index: ordered.length });
      ordered.push(file);
    }
  }
  return { ordered, rows };
}

/** `M path  +3 −1`, `R old → new`, with `filter` when the work tree side isn't read. */
export function fileRowText(file: ChangedFile): string {
  const name =
    file.origPath !== undefined ? `${displayPath(file.origPath)} → ${displayPath(file.path)}` : displayPath(file.path);
  const counts = file.filtered
    ? "filter"
    : file.added !== null && file.removed !== null
      ? `+${file.added} −${file.removed}`
      : "";
  return `${file.kind} ${name}${counts ? `  ${counts}` : ""}`;
}

function shownText(text: string): string {
  return showControls(text.replace(/\r$/, "").replace(/\t/g, "  "));
}

/** One file's diff as pager lines, with the line index of every hunk header. */
export function buildDiffDocument(diff: FileDiff): { lines: ViewLine[]; hunkStarts: number[] } {
  if (diff.kind === "notice") {
    return { lines: [{ text: stripTerminalControls(diff.message), tone: "faint" }], hunkStarts: [] };
  }
  let widest = 1;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines)
      widest = Math.max(widest, String(line.oldNo ?? "").length, String(line.newNo ?? "").length);
  }
  const num = (n: number | undefined) => String(n ?? "").padStart(widest);
  const lines: ViewLine[] = [];
  const hunkStarts: number[] = [];
  for (const hunk of diff.hunks) {
    if (hunk.header) {
      hunkStarts.push(lines.length);
      lines.push({ text: shownText(hunk.header), tone: "path" });
    }
    for (const line of hunk.lines) {
      if (line.kind === "meta") {
        lines.push({ text: shownText(line.text), tone: "faint" });
        continue;
      }
      const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      lines.push({
        text: `${num(line.oldNo)} ${num(line.newNo)} ${marker} ${shownText(line.text)}`,
        tone: line.kind === "add" ? "add" : line.kind === "del" ? "remove" : "context",
      });
    }
  }
  if (lines.length === 0) lines.push({ text: "(no content)", tone: "faint" });
  return { lines, hunkStarts };
}

/** The hunk header after (`+1`) or before (`-1`) line `from`, or null at either end. */
export function adjacentHunk(hunkStarts: readonly number[], from: number, direction: 1 | -1): number | null {
  if (direction > 0) return hunkStarts.find((start) => start > from) ?? null;
  for (let i = hunkStarts.length - 1; i >= 0; i--) if (hunkStarts[i]! < from) return hunkStarts[i]!;
  return null;
}
