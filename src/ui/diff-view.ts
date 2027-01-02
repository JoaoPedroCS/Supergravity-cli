import path from "node:path";
import wrapAnsi from "wrap-ansi";
import type { ChangedFile, DiffLine, DiffSide, FileDiff } from "../git/working-tree.js";
import type { SessionState } from "../types/acp.js";
import { showControls, stripTerminalControls } from "../util/terminal-text.js";
import {
  buildInlineDiffSpans,
  commonPrefixSuffix,
  type DetailSpan,
  formatContextSpans,
  sliceSpansForPieces,
} from "./permission-details.js";
import { cellWidth } from "./text-layout.js";
import type { ModelTheme } from "./theme.js";
import type { ViewLine } from "./tool-call-view.js";

const GROUPS: ReadonlyArray<{ side: DiffSide; title: string }> = [
  { side: "staged", title: "Staged" },
  { side: "unstaged", title: "Unstaged" },
  { side: "untracked", title: "Untracked" },
];

export function displayPath(path: string): string {
  return showControls(path);
}

export type ListRow = { kind: "group"; title: string } | { kind: "file"; file: ChangedFile; index: number };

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

export function sessionDiffPaths(session: SessionState | null): string[] {
  const paths = new Set<string>();
  if (session)
    for (const entry of [...session.entries, session.activeTurn]) {
      for (const call of entry?.toolCalls ?? []) {
        for (const name of call.diffPaths ?? []) paths.add(path.resolve(session.cwd, name));
        for (const diff of call.diffs ?? []) if (!diff.pathTruncated) paths.add(path.resolve(session.cwd, diff.path));
      }
    }
  return [...paths];
}

export function hunkQuote(diff: FileDiff | null, index: number, name: string): string | null {
  if (diff?.kind !== "patch" || displayPath(name) !== name) return null;
  const lines = diff.hunks.filter((h) => h.header)[index]?.lines;
  const numbers = lines?.flatMap((l) => (l.newNo === undefined ? [] : [l.newNo]));
  return numbers?.length ? `@${name}#L${numbers[0]}-${numbers.at(-1)}` : null;
}

function splitRows(left: ViewLine | undefined, right: ViewLine | undefined, width: number): ViewLine[] {
  const half = Math.floor((width - 3) / 2);
  function pieces(line?: ViewLine) {
    if (!line) return [];
    const rows = wrapAnsi(line.text, half, { hard: true, trim: false, wordWrap: false }).split("\n");
    return sliceSpansForPieces(line.spans ?? [{ text: line.text }], rows);
  }
  const a = pieces(left),
    b = pieces(right);
  return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => {
    const before = a[i] ?? [];
    const pad = half - cellWidth(before.map((s) => s.text).join(""));
    const spans = [...before, { text: " ".repeat(Math.max(0, pad)) + " │ ", dim: true }, ...(b[i] ?? [])];
    return { text: spans.map((s) => s.text).join(""), tone: "context", spans };
  });
}

export function buildSplitDiffDocument(diff: FileDiff, name: string, theme: ModelTheme, width: number) {
  return buildDiffDocument(diff, name, theme, Math.max(10, width));
}

type DiffViewLine = ViewLine & { source?: DiffLine; paired?: DiffLine };

export function buildDiffDocument(
  diff: FileDiff,
  name = "",
  theme?: ModelTheme,
  splitWidth?: number,
): { lines: DiffViewLine[]; hunkStarts: number[] } {
  if (diff.kind === "notice") {
    return { lines: [{ text: stripTerminalControls(diff.message), tone: "faint" }], hunkStarts: [] };
  }
  let widest = 1;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines)
      widest = Math.max(widest, String(line.oldNo ?? "").length, String(line.newNo ?? "").length);
  }
  const num = (n: number | undefined) => String(n ?? "").padStart(widest);
  const lines: DiffViewLine[] = [];
  const hunkStarts: number[] = [];
  for (const hunk of diff.hunks) {
    if (hunk.header) {
      hunkStarts.push(lines.length);
      lines.push({ text: shownText(hunk.header), tone: "path" });
    }
    const render = (line: DiffLine, other?: DiffLine): ViewLine => {
      const text = shownText(line.text);
      const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
      const prefix = splitWidth ? num(line.oldNo ?? line.newNo) + " " : `${num(line.oldNo)} ${num(line.newNo)} `;
      let spans: DetailSpan[] | undefined;
      if (theme && theme.colorMode !== "none") {
        const { semantic, colorMode } = theme;
        if (marker === " ") spans = formatContextSpans(text, name, semantic, colorMode);
        else {
          const color = marker === "+" ? semantic.diffAdd : semantic.diffRemove;
          const bg = marker === "+" ? semantic.diffAddBg : semantic.diffRemoveBg;
          if (other) {
            const match = commonPrefixSuffix(text, shownText(other.text));
            spans = buildInlineDiffSpans(
              marker,
              text,
              match.prefix,
              match.suffix,
              color,
              colorMode === "truecolor" ? bg : undefined,
            );
          }
          spans ??= [{ text: marker + " " + text, color }];
        }
      }
      return {
        text: prefix + marker + " " + text,
        tone: marker === "+" ? "add" : marker === "-" ? "remove" : "context",
        ...(spans ? { spans: [{ text: prefix, dim: true }, ...spans] } : {}),
      };
    };
    for (let i = 0; i < hunk.lines.length; ) {
      const line = hunk.lines[i]!;
      if (line.kind === "meta") {
        lines.push({ text: shownText(line.text), tone: "faint", source: line });
        i++;
        continue;
      }
      if (line.kind === "context") {
        const rows = splitWidth
          ? splitRows(render(line), render({ ...line, oldNo: line.newNo }), splitWidth)
          : [render(line)];
        for (const row of rows) lines.push({ ...row, source: line });
        i++;
        continue;
      }
      const before: DiffLine[] = [],
        after: DiffLine[] = [];
      while (hunk.lines[i]?.kind === "del") before.push(hunk.lines[i++]!);
      while (hunk.lines[i]?.kind === "add") after.push(hunk.lines[i++]!);
      const left = before.map((l, k) => render(l, after[k])),
        right = after.map((l, k) => render(l, before[k]));
      if (splitWidth) {
        for (let k = 0; k < Math.max(left.length, right.length); k++)
          for (const row of splitRows(left[k], right[k], splitWidth))
            lines.push({
              ...row,
              source: before[k] ?? after[k]!,
              ...(before[k] && after[k] ? { paired: after[k] } : {}),
            });
      } else {
        left.forEach((row, k) => lines.push({ ...row, source: before[k]! }));
        right.forEach((row, k) => lines.push({ ...row, source: after[k]! }));
      }
    }
  }
  if (lines.length === 0) lines.push({ text: "(no content)", tone: "faint" });
  return { lines, hunkStarts };
}

export function adjacentHunk(hunkStarts: readonly number[], from: number, direction: 1 | -1): number | null {
  if (direction > 0) return hunkStarts.find((start) => start > from) ?? null;
  for (let i = hunkStarts.length - 1; i >= 0; i--) if (hunkStarts[i]! < from) return hunkStarts[i]!;
  return null;
}
