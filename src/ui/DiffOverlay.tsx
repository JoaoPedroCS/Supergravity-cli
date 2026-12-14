import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import {
  readFileDiff,
  readWorkingTreeStatus,
  type ChangedFile,
  type FileDiff,
  type WorkingTreeStatus,
} from "../git/working-tree.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { adjacentHunk, buildDiffDocument, buildFileList, displayPath, fileRowText } from "./diff-view.js";
import { truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { toneColor } from "./ToolCallViewer.js";
import {
  PAGER_START,
  WrappedDocument,
  clampTop,
  endPosition,
  moveRows,
  pageRows,
  type PagerPosition,
} from "./tool-call-view.js";
import { PickerFrame } from "./use-windowed-list.js";
import { useShowHints } from "./hint-preference.js";
import { shortcutHints } from "./shortcuts.js";

/** Where `/diff` reads from; injectable so tests can hand it fixed results. */
export interface DiffReader {
  readStatus: (folder: string) => Promise<WorkingTreeStatus>;
  readDiff: (folder: string, file: ChangedFile) => Promise<FileDiff>;
}

const GIT_READER: DiffReader = { readStatus: readWorkingTreeStatus, readDiff: readFileDiff };

export interface DiffOverlayProps {
  /** The active session's folder; Git finds the repository from here. */
  folder: string;
  columns: number;
  maxHeightRows: number;
  onClose: () => void;
  reader?: DiffReader;
}

/** Border, title, location, attribution warning, spacer and the position line. */
const CHROME_ROWS = 7;
const CHROME_COLUMNS = 4;
/** Below this many columns the file list sits above the diff instead of beside it. */
const SIDE_BY_SIDE_MIN_COLUMNS = 100;
const NOT_ATTRIBUTED = "Not attributed to sessions: includes edits by any session, a shell or you";

/** Read-only browser of the working tree's staged, unstaged and untracked changes. */
export function DiffOverlay({
  folder,
  columns,
  maxHeightRows,
  onClose,
  reader = GIT_READER,
}: DiffOverlayProps): React.JSX.Element {
  const { semantic } = useTheme();
  const showHints = useShowHints();
  const [status, setStatus] = useState<WorkingTreeStatus | null>(null);
  const [selected, setSelected] = useState(0);
  const [focus, setFocus] = useState<"list" | "diff">("list");
  const [diff, setDiff] = useState<{ file: ChangedFile; diff: FileDiff } | null>(null);
  const [top, setTop] = useState<PagerPosition | null>(null);
  /** The hunk `n`/`p` last moved to; it stays current when the whole diff fits on the page. */
  const [hunkLine, setHunkLine] = useState<number | null>(null);
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    let live = true;
    setStatus(null);
    void reader.readStatus(folder).then((next) => {
      if (live) setStatus(next);
    });
    return () => {
      live = false;
    };
  }, [reader, folder, reloads]);

  const { ordered, rows: listRows } = useMemo(
    () => buildFileList(status?.kind === "repo" ? status.files : []),
    [status],
  );
  const index = Math.min(selected, Math.max(0, ordered.length - 1));
  const file = ordered[index] ?? null;

  useEffect(() => {
    if (!file) return;
    let live = true;
    setDiff(null);
    setTop(null);
    setHunkLine(null);
    void reader.readDiff(folder, file).then((next) => {
      if (live) setDiff({ file, diff: next });
    });
    return () => {
      live = false;
    };
  }, [reader, folder, file]);

  // A stacked preview needs a group, a file, a divider and four patch rows.
  const singlePane = columns < SIDE_BY_SIDE_MIN_COLUMNS && maxHeightRows < CHROME_ROWS + 7;
  const focusedFile = singlePane && focus === "diff" ? file : null;
  const width = Math.max(1, columns - (singlePane ? 2 : CHROME_COLUMNS));
  const bodyRows = singlePane ? Math.max(1, maxHeightRows - 2) : Math.max(3, maxHeightRows - CHROME_ROWS);
  const sideBySide = columns >= SIDE_BY_SIDE_MIN_COLUMNS;
  const listWidth = sideBySide ? Math.min(50, Math.floor(width * 0.4)) : width;
  const diffWidth = sideBySide ? Math.max(1, width - listWidth - 1) : width;
  const listHeight = singlePane
    ? Math.max(1, bodyRows - 1)
    : sideBySide
      ? bodyRows
      : Math.min(listRows.length, Math.max(2, Math.floor(bodyRows / 3)));
  const diffHeight = singlePane || sideBySide ? bodyRows : Math.max(1, bodyRows - listHeight - 1);

  const shown = diff && diff.file === file ? diff.diff : null;
  const { lines, hunkStarts } = useMemo(
    () => (shown ? buildDiffDocument(shown) : { lines: [], hunkStarts: [] }),
    [shown],
  );
  const doc = useMemo(() => new WrappedDocument(lines, diffWidth), [lines, diffWidth]);
  // Leave room for the replacement when a hunk starts with several context rows.
  const hunkTop = (start: number): PagerPosition => {
    let line = start;
    if (focusedFile) {
      if (lines[line]?.tone === "path") line++;
      while (lines[line]?.tone === "context") line++;
      if (lines[line]?.tone === "remove" || lines[line]?.tone === "add") {
        const first = moveRows(doc, { line, offset: 0 }, -Math.max(0, diffHeight - 2));
        if (first.line >= start) return first;
      }
    }
    return { line: start, offset: 0 };
  };
  const pageTop = clampTop(doc, top ?? hunkTop(0), diffHeight);
  // Keys in one input chunk see the position the previous key set.
  const topRef = useRef(pageTop);
  topRef.current = pageTop;
  const hunkRef = useRef(hunkLine);
  hunkRef.current = hunkLine;

  const scrollTo = useCallback((next: PagerPosition, hunk: number | null = null) => {
    topRef.current = next;
    hunkRef.current = hunk;
    setTop(next);
    setHunkLine(hunk);
  }, []);

  useInput((input, key) => {
    if (key.escape || input === "q") {
      onClose();
      return;
    }
    if (input === "r") {
      setReloads((n) => n + 1);
      return;
    }
    if (key.home || key.end) {
      scrollTo(key.home ? PAGER_START : endPosition(doc, diffHeight));
      return;
    }
    if (key.pageUp || key.pageDown) {
      const page = Math.max(1, diffHeight - 1);
      scrollTo(clampTop(doc, moveRows(doc, topRef.current, key.pageUp ? -page : page), diffHeight));
      return;
    }
    if (input === "n" || input === "p") {
      const start = adjacentHunk(hunkStarts, hunkRef.current ?? topRef.current.line, input === "n" ? 1 : -1);
      if (start !== null) scrollTo(clampTop(doc, hunkTop(start), diffHeight), start);
      return;
    }
    if (key.return || key.rightArrow) {
      if (file) setFocus("diff");
      return;
    }
    if (key.leftArrow) {
      setFocus("list");
      return;
    }
    if (key.upArrow || key.downArrow) {
      const step = key.upArrow ? -1 : 1;
      if (focus === "diff") scrollTo(clampTop(doc, moveRows(doc, topRef.current, step), diffHeight));
      else setSelected((current) => Math.max(0, Math.min(ordered.length - 1, current + step)));
    }
  });

  const location =
    status?.kind === "repo"
      ? `${displayPath(status.root)}${status.branch ? ` · ${displayPath(status.branch)}` : ""}`
      : null;
  // The warning has a row of its own, so a long root can't push it out of view.
  const frame = (body: React.ReactNode, position = "") => (
    <PickerFrame
      condensed={singlePane}
      title={
        focusedFile
          ? truncateCells(
              `${focusedFile.side} · ${displayPath(focusedFile.path)}`,
              showHints ? Math.max(1, width - 22) : width,
            )
          : "Working-tree changes"
      }
      {...(location && !singlePane ? { subtitle: truncateCells(location, width) } : {})}
      hint={
        status?.kind === "error"
          ? shortcutHints("diffReload", "diffClose")
          : focusedFile
            ? shortcutHints("diffBack", "diffClose", "diffHunk", "diffReload")
            : shortcutHints("diffFiles", "diffOpen", "diffHunk", "diffReload", "diffClose")
      }
      {...(status?.kind === "error" ? { essentialHints: shortcutHints("diffReload") } : {})}
      columns={columns}
      showSpacer={false}
    >
      <Text dimColor wrap="truncate-end">
        {singlePane ? "Not attributed to sessions · all local edits" : NOT_ATTRIBUTED}
      </Text>
      <Box flexDirection="column" marginTop={singlePane ? 0 : 1}>
        {body}
        {position && !focusedFile ? (
          <Text dimColor wrap="truncate-end">
            {position}
          </Text>
        ) : null}
      </Box>
    </PickerFrame>
  );

  if (status === null) return frame(<Text dimColor>Reading changes…</Text>);
  if (status.kind === "not-a-repo") {
    return frame(
      <Text wrap="wrap">
        {`Not a Git repository: /diff shows Git working-tree changes (${displayPath(status.folder)})`}
      </Text>,
    );
  }
  if (status.kind === "error") {
    return frame(
      <Text color={semantic.statusError} wrap="wrap">
        {stripTerminalControls(status.message)}
      </Text>,
    );
  }
  if (ordered.length === 0) return frame(<Text dimColor>No changes</Text>);

  const selectedRow = listRows.findIndex((row) => row.kind === "file" && row.index === index);
  const listStart = Math.max(0, Math.min(selectedRow - Math.floor(listHeight / 2), listRows.length - listHeight));
  const list = (
    <Box flexDirection="column" width={listWidth} flexShrink={0}>
      {listRows.slice(listStart, listStart + listHeight).map((row, i) =>
        row.kind === "group" ? (
          <Text key={`g${i}`} bold wrap="truncate-end">
            {row.title}
          </Text>
        ) : (
          <Text
            key={`f${row.index}`}
            wrap="truncate-end"
            inverse={row.index === index && focus === "list"}
            bold={row.index === index}
            dimColor={row.file.filtered}
          >
            {truncateCells(` ${fileRowText(row.file)}`, listWidth)}
          </Text>
        ),
      )}
    </Box>
  );
  const page = pageRows(doc, pageTop, diffHeight);
  const pane = (
    <Box flexDirection="column" width={diffWidth}>
      {shown === null ? (
        <Text dimColor>Reading diff…</Text>
      ) : (
        page.map((row, i) => {
          const tone = toneColor(lines[row.line]!.tone, semantic);
          return (
            <Text key={i} wrap="truncate-end" color={tone.color} dimColor={tone.dim}>
              {row.text.length > 0 ? row.text : " "}
            </Text>
          );
        })
      )}
    </Box>
  );
  const hunk = hunkStarts.filter((start) => start <= (hunkLine ?? pageTop.line)).length;
  const omitted = status.omitted > 0 ? ` · ${status.omitted} more files not shown` : "";
  const noCounts = status.countsError ? ` · no line counts: ${stripTerminalControls(status.countsError)}` : "";
  const position = `file ${index + 1}/${ordered.length}${hunkStarts.length > 0 ? ` · hunk ${Math.max(1, hunk)}/${hunkStarts.length}` : ""}${omitted}${noCounts}`;
  if (singlePane) return frame(focusedFile ? pane : list, position);
  return frame(
    sideBySide ? (
      <Box flexDirection="row" gap={1} height={bodyRows}>
        {list}
        {pane}
      </Box>
    ) : (
      <Box flexDirection="column">
        {list}
        <Text dimColor>{"─".repeat(Math.min(width, 40))}</Text>
        {pane}
      </Box>
    ),
    position,
  );
}
