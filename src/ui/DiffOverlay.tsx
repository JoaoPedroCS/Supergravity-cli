import { prepareDiffAction, stageFile, unstageFile, discardFile, type DiffAction } from "../git/diff-actions.js";
import path from "node:path";
import { Box, Text } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ChangedFile,
  type FileDiff,
  readFileDiff,
  readRefDiffStatus,
  readRefFileDiff,
  readWorkingTreeStatus,
  type WorkingTreeStatus,
} from "../git/working-tree.js";
import type { SessionState } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import {
  adjacentHunk,
  buildDiffDocument,
  buildFileList,
  buildSplitDiffDocument,
  displayPath,
  fileRowText,
  hunkQuote,
  sessionDiffPaths,
} from "./diff-view.js";
import { useShowHints } from "./hint-preference.js";
import { isPlainKey, useSafeInput } from "./input-adapter.js";
import { Scrollbar } from "./Scrollbar.js";
import { shortcutHints } from "./shortcuts.js";
import { toneColor } from "./ToolCallViewer.js";
import { truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import {
  clampTop,
  endPosition,
  moveRows,
  PAGER_START,
  type PagerPosition,
  pageRows,
  resolvePagerDocument,
} from "./tool-call-view.js";
import { PickerFrame } from "./use-windowed-list.js";

export interface DiffReader {
  readStatus: (folder: string) => Promise<WorkingTreeStatus>;
  readDiff: (folder: string, file: ChangedFile) => Promise<FileDiff>;
}

const GIT_READER: DiffReader = { readStatus: readWorkingTreeStatus, readDiff: readFileDiff };

export interface DiffOverlayProps {
  folder: string;
  columns: number;
  maxHeightRows: number;
  onClose: () => void;
  reader?: DiffReader;
  baseRef?: string | undefined;
  session?: SessionState | null;
  instanceId?: number;
  isCurrent?: () => boolean;
  onQuote?: (text: string) => boolean;
}

const CHROME_ROWS = 7;
const CHROME_COLUMNS = 4;
const SIDE_BY_SIDE_MIN_COLUMNS = 100;
const NOT_ATTRIBUTED = "Not attributed to sessions · any session, a shell or you · f filters known paths";

export function DiffOverlay({
  folder,
  columns,
  maxHeightRows,
  onClose,
  baseRef,
  session = null,
  instanceId,
  isCurrent,
  onQuote,
  reader = GIT_READER,
}: DiffOverlayProps): React.JSX.Element {
  const theme = useTheme();
  const { semantic } = theme;
  const owner = useRef(session?.sessionId);
  const active = useRef(true);
  active.current = owner.current === session?.sessionId && (isCurrent?.() ?? true);
  const guard = useRef(isCurrent);
  guard.current = isCurrent;
  const current = useCallback(() => active.current && (guard.current?.() ?? true), []);
  const [split, setSplit] = useState(false);
  const [filtered, setFiltered] = useState(false);
  const transitioning = useRef(false);
  React.useLayoutEffect(() => {
    transitioning.current = false;
  });
  const paths = useMemo(() => new Set(sessionDiffPaths(session)), [session, session?.entries, session?.activeTurn]);
  const showHints = useShowHints();
  const [load, setLoad] = useState(() => ({ folder, reader, generation: 0 }));
  const activeLoad =
    load.folder === folder && load.reader === reader ? load : { folder, reader, generation: load.generation + 1 };
  if (activeLoad !== load) {
    setLoad(activeLoad);
  }
  const [statusState, setStatusState] = useState<{
    generation: number;
    value: WorkingTreeStatus;
  } | null>(null);
  const [selected, setSelected] = useState(0);
  const [focus, setFocus] = useState<"list" | "diff">("list");
  const [diff, setDiff] = useState<{ file: ChangedFile; diff: FileDiff; action?: DiffAction; refusal?: string } | null>(
    null,
  );
  const [top, setTop] = useState<{
    position: PagerPosition;
    lines: ReturnType<typeof buildDiffDocument>["lines"];
  } | null>(null);
  const [hunkIndex, setHunkIndex] = useState<number | null>(null);
  const closedRef = useRef(false);

  const [confirm, setConfirm] = useState<"cancel" | "discard" | null>(null);
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const refresh = () => {
    transitioning.current = true;
    setNotice("");
    setLoad((previous) => ({ ...previous, generation: previous.generation + 1 }));
  };
  React.useLayoutEffect(
    () => () => {
      active.current = false;
    },
    [],
  );

  const { generation } = activeLoad;

  useEffect(() => {
    let live = true;
    void (baseRef ? readRefDiffStatus(folder, baseRef) : reader.readStatus(folder))
      .then((value) => {
        if (live && current()) setStatusState({ generation, value });
      })
      .catch((error: unknown) => {
        if (live && current()) setStatusState({ generation, value: { kind: "error", message: errorMessage(error) } });
      });
    return () => {
      live = false;
    };
  }, [reader, folder, generation, baseRef, current]);

  const status = statusState && statusState.generation === generation ? statusState.value : null;

  const { ordered, rows: listRows } = useMemo(
    () =>
      buildFileList(
        status?.kind === "repo"
          ? status.files.filter(
              (f) =>
                !filtered ||
                paths.has(path.resolve(status.root, f.path)) ||
                Boolean(f.origPath && paths.has(path.resolve(status.root, f.origPath))),
            )
          : [],
      ),
    [status, filtered, paths],
  );
  const index = Math.min(selected, Math.max(0, ordered.length - 1));
  const file = ordered[index] ?? null;

  useEffect(() => {
    if (!file) return;
    let live = true;
    setDiff(null);
    setTop(null);
    setHunkIndex(null);
    setNotice("");
    setConfirm(null);
    const prepare = async (): Promise<{ action?: DiffAction; refusal?: string }> => {
      if (reader !== GIT_READER || baseRef || status?.kind !== "repo") return {};
      try {
        return { action: await prepareDiffAction(folder, status, file) };
      } catch (error) {
        return { refusal: errorMessage(error) };
      }
    };
    void prepare()
      .then(async (evidence) => {
        if (!live || !current()) return;
        const next = await (status?.kind === "repo" && status.baseId
          ? readRefFileDiff(folder, file, status.baseId)
          : reader.readDiff(folder, file));
        if (live && current()) setDiff({ file, diff: next, ...evidence });
      })
      .catch((error: unknown) => {
        if (live && current()) setDiff({ file, diff: { kind: "notice", message: errorMessage(error) } });
      });
    return () => {
      live = false;
    };
  }, [reader, folder, file, status, baseRef, current]);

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
    () =>
      shown
        ? split && columns >= 140
          ? buildSplitDiffDocument(shown, file?.path ?? "", theme, diffWidth - 1)
          : buildDiffDocument(shown, file?.path, theme)
        : { lines: [], hunkStarts: [] },
    [shown, file, theme, split, columns, diffWidth],
  );
  const {
    doc,
    contentWidth: diffContentWidth,
    showScrollbar: showDiffScrollbar,
  } = useMemo(() => resolvePagerDocument(lines, diffWidth, diffHeight), [lines, diffWidth, diffHeight]);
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
  const selectedStart = hunkIndex === null ? undefined : hunkStarts[hunkIndex];
  const anchoredTop = () => {
    if (!top) return hunkTop(selectedStart ?? 0);
    if (top.lines === lines) return top.position;
    const source = top.lines[top.position.line]?.source;
    if (!source) return { line: selectedStart ?? top.position.line, offset: 0 };
    const line = lines.findIndex((row) => row.source === source || row.paired === source);
    return { line: line < 0 ? (selectedStart ?? 0) : line, offset: top.position.offset };
  };
  const pageTop = clampTop(doc, anchoredTop(), diffHeight);
  const topRef = useRef(pageTop);
  topRef.current = pageTop;
  const hunkRef = useRef(hunkIndex);
  hunkRef.current = hunkIndex;

  const scrollTo = (next: PagerPosition, jump?: number) => {
    const hunk = jump ?? hunkStarts.findLastIndex((start) => start <= next.line);
    topRef.current = next;
    hunkRef.current = hunk < 0 ? null : hunk;
    setTop(jump === undefined ? { position: next, lines } : null);
    setHunkIndex(hunkRef.current);
  };

  const action = shown?.kind === "patch" && diff?.file === file ? diff?.action : undefined;
  const apply = (discard: boolean) => {
    if (!action || pending.current) return;
    pending.current = true;
    setConfirm(null);
    setNotice("Applying…");
    const run = discard ? discardFile : action.file.side === "staged" ? unstageFile : stageFile;
    void run(action, current).then(
      () => {
        pending.current = false;
        if (current()) refresh();
      },
      (error) => {
        pending.current = false;
        if (current()) setNotice(stripTerminalControls(errorMessage(error)));
      },
    );
  };
  useSafeInput(
    (input, key, controls) => {
      if (closedRef.current || !current() || pending.current) return;
      if (confirm) {
        if (transitioning.current || !isPlainKey(key)) return;
        transitioning.current = true;
        if (key.escape || input === "q") setConfirm(null);
        else if (key.leftArrow || key.rightArrow || key.tab) setConfirm(confirm === "cancel" ? "discard" : "cancel");
        else if (key.return) {
          if (confirm === "discard") apply(true);
          else setConfirm(null);
        } else transitioning.current = false;
        return;
      }
      if (isPlainKey(key) && !transitioning.current) {
        if (!baseRef && (input === " " || input === "d") && file) {
          if (!action) {
            setNotice(stripTerminalControls(diff?.refusal ?? "Action unavailable for this preview"));
            return;
          }
          if (input === " ") apply(false);
          else if (file.side === "unstaged" && ["M", "D"].includes(file.kind)) {
            transitioning.current = true;
            setConfirm("cancel");
          } else setNotice("Discard requires tracked unstaged changes");
          return;
        }
        if (input === "v" && columns >= 140) {
          setSplit((v) => !v);
          return;
        }
        if (input === "f") {
          transitioning.current = true;
          setFiltered((v) => !v);
          setSelected(0);
          setFocus("list");
          return;
        }
        if (input === "a" && file && !file.notUtf8 && onQuote) {
          const index = hunkRef.current ?? Math.max(0, hunkStarts.filter((n) => n <= topRef.current.line).length - 1);
          const quote = hunkQuote(shown, index, file.path);
          if (quote && onQuote(quote)) {
            controls.consume();
            onClose();
          }
          return;
        }
      }
      if (key.escape || (isPlainKey(key) && input === "q")) {
        controls.consume();
        closedRef.current = true;
        onClose();
        return;
      }
      if (isPlainKey(key) && input === "r") {
        refresh();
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
      if (isPlainKey(key) && (input === "n" || input === "p")) {
        const start = adjacentHunk(
          hunkStarts,
          hunkRef.current === null ? topRef.current.line : (hunkStarts[hunkRef.current] ?? topRef.current.line),
          input === "n" ? 1 : -1,
        );
        if (start !== null) scrollTo(clampTop(doc, hunkTop(start), diffHeight), hunkStarts.indexOf(start));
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
        else {
          if (index + step >= 0 && index + step < ordered.length) transitioning.current = true;
          setSelected((current) => Math.max(0, Math.min(ordered.length - 1, current + step)));
        }
      }
    },
    { onPaste: "ignore", allowRepeat: true, singleShot: { instanceKey: instanceId } },
  );

  const location =
    status?.kind === "repo"
      ? `${displayPath(status.root)}${status.branch ? ` · ${displayPath(status.branch)}` : ""}`
      : null;
  const frame = (body: React.ReactNode, position = "") => (
    <PickerFrame
      condensed={singlePane}
      title={
        focusedFile
          ? truncateCells(
              `${baseRef ? "Compared" : focusedFile.side} · ${displayPath(focusedFile.path)}`,
              showHints ? Math.max(1, width - 22) : width,
            )
          : baseRef
            ? "Changes vs " + displayPath(baseRef)
            : "Working-tree changes"
      }
      {...(location && !singlePane ? { subtitle: truncateCells(location, width) } : {})}
      hint={
        status?.kind === "error"
          ? shortcutHints("diffReload", "diffClose")
          : focusedFile
            ? shortcutHints("diffBack", "diffClose", "diffHunk", "diffReload")
            : shortcutHints(
                "diffFiles",
                "diffOpen",
                "diffHunk",
                ...(!baseRef ? ["diffStage" as const, "diffDiscard" as const] : []),
                "diffQuote",
                "diffFilter",
                ...(columns >= 140 ? ["diffSplit" as const] : []),
                "diffReload",
                "diffClose",
              )
      }
      {...(status?.kind === "error" ? { essentialHints: shortcutHints("diffReload") } : {})}
      columns={columns}
      showSpacer={false}
    >
      <Text dimColor wrap="truncate-end">
        {confirm && file
          ? `${confirm === "cancel" ? "[Cancel]  Discard" : " Cancel  [Discard]"}  ${displayPath(file.path)}`
          : notice ||
            (filtered
              ? "Session paths only · incomplete attribution · f shows all"
              : singlePane
                ? "Not attributed to sessions · all local edits"
                : NOT_ATTRIBUTED)}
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
  const showListScrollbar = listWidth > 2 && listHeight > 0 && listRows.length > listHeight;
  const listContentWidth = showListScrollbar ? listWidth - 1 : listWidth;
  const visibleListRows = listRows.slice(listStart, listStart + listHeight);
  const list = (
    <Box flexDirection="row" width={listWidth} flexShrink={0}>
      <Box flexDirection="column" width={listContentWidth} flexShrink={0}>
        {visibleListRows.map((row, i) =>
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
              {truncateCells(` ${fileRowText(row.file)}`, listContentWidth)}
            </Text>
          ),
        )}
      </Box>
      {showListScrollbar ? (
        <Scrollbar
          total={listRows.length}
          viewport={listHeight}
          offset={listStart}
          trackHeight={visibleListRows.length}
        />
      ) : null}
    </Box>
  );
  const page = pageRows(doc, pageTop, diffHeight);
  const pane = (
    <Box flexDirection="row" width={diffWidth}>
      <Box flexDirection="column" width={diffContentWidth} flexShrink={0}>
        {shown === null ? (
          <Text dimColor>Reading diff…</Text>
        ) : (
          page.map((row, i) => {
            const tone = toneColor(lines[row.line]!.tone, semantic);
            return (
              <Text key={i} wrap="truncate-end" color={tone.color} dimColor={tone.dim}>
                {theme.colorMode !== "none" && row.spans?.length
                  ? row.spans.map(({ text, color, backgroundColor, bold, dim }, j) => (
                      <Text key={j} color={color} backgroundColor={backgroundColor} bold={bold} dimColor={dim}>
                        {text}
                      </Text>
                    ))
                  : row.text.length > 0
                    ? row.text
                    : " "}
              </Text>
            );
          })
        )}
      </Box>
      {shown !== null && showDiffScrollbar ? (
        <Scrollbar
          total={doc.totalRows}
          viewport={diffHeight}
          offset={doc.rowIndex(pageTop)}
          trackHeight={page.length}
        />
      ) : null}
    </Box>
  );
  const hunk = hunkIndex === null ? hunkStarts.filter((start) => start <= pageTop.line).length : hunkIndex + 1;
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
