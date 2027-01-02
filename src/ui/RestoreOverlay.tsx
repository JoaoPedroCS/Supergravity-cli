import { Box, Text } from "ink";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyRestore,
  formatBlockingSessionsMessage,
  previewRestore,
  type RestorePreview,
  type RestorePreviewFile,
} from "../git/checkpoint-restore.js";
import type { CheckpointService, CheckpointSummary } from "../git/checkpoints.js";
import type { SessionId } from "../domain/ids.js";
import type { SessionStore } from "../store/session-store.js";
import { errorMessage } from "../util/guards.js";
import { showControls, stripTerminalControls } from "../util/terminal-text.js";
import { isPlainKey, useSafeInput } from "./input-adapter.js";
import { Scrollbar } from "./Scrollbar.js";
import { shortcutHints } from "./shortcuts.js";
import { truncateCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { PickerFrame } from "./use-windowed-list.js";

export interface RestoreOverlayProps {
  enabled: boolean;
  checkpointService?: CheckpointService | undefined;
  folder: string;
  sessionId: SessionId | null;
  store: SessionStore;
  columns: number;
  maxHeightRows: number;
  instanceId?: number;
  isCurrent?: () => boolean;
  onComplete?: (message: string) => void;
  onClose: () => void;
}

const LOCAL_ONLY_NOTE = "Local files only · conversation history and Git refs stay untouched";
const CHROME_ROWS = 7;

function formatCheckpointTime(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function effectTag(effect: RestorePreviewFile["effect"]): string {
  if (effect === "delete") return "DEL";
  if (effect === "recreate") return "ADD";
  return "MOD";
}

function formatCounts(file: RestorePreviewFile): string {
  if (file.confidence === "unsafe") return "unsafe";
  if (file.isBinary) return "binary";
  if (file.added !== null && file.removed !== null) return `+${file.added} -${file.removed}`;
  return "";
}

function formatCheckpointRow(item: CheckpointSummary, compact: boolean): string {
  const time = formatCheckpointTime(item.createdAt);
  const count =
    item.changedFileCount !== undefined
      ? `${item.changedFileCount} changed`
      : `${item.fileCount} ${item.fileCount === 1 ? "file" : "files"}`;
  const snippet = showControls(item.promptSnippet);
  return compact ? `${time} · ${count} · ${snippet}` : `${time}  ${count.padEnd(11)}  ${snippet}`;
}

export function RestoreOverlay(props: RestoreOverlayProps): React.JSX.Element {
  return (
    <RestoreInstance
      key={JSON.stringify([props.instanceId, props.sessionId, props.folder, props.enabled])}
      {...props}
    />
  );
}

function RestoreInstance({
  enabled,
  checkpointService,
  folder,
  sessionId,
  store,
  columns,
  maxHeightRows,
  instanceId,
  isCurrent,
  onComplete,
  onClose,
}: RestoreOverlayProps): React.JSX.Element {
  const { semantic } = useTheme();
  const ownerRef = useRef(sessionId);
  const activeRef = useRef(true);
  activeRef.current = ownerRef.current === sessionId && (isCurrent?.() ?? true);
  const guardRef = useRef(isCurrent);
  guardRef.current = isCurrent;
  const current = useCallback(() => activeRef.current && (guardRef.current?.() ?? true), []);

  const transitioningRef = useRef(false);
  React.useLayoutEffect(() => {
    transitioningRef.current = false;
  });
  React.useLayoutEffect(
    () => () => {
      activeRef.current = false;
    },
    [],
  );

  const closedRef = useRef(false);
  const pendingRef = useRef(false);
  const [step, setStep] = useState<"list" | "preview">("list");
  const [generation, setGeneration] = useState(0);
  const [listState, setListState] = useState<
    | { kind: "loading"; generation: number }
    | { kind: "not-a-repo"; generation: number }
    | { kind: "ready"; generation: number; items: readonly CheckpointSummary[] }
    | { kind: "error"; generation: number; message: string }
  >({ kind: "loading", generation: 0 });
  const [listIndex, setListIndex] = useState(0);
  const [activeCheckpoint, setActiveCheckpoint] = useState<CheckpointSummary | null>(null);

  const [previewState, setPreviewState] = useState<
    | { kind: "idle"; generation: number }
    | { kind: "loading"; generation: number }
    | { kind: "ready"; generation: number; preview: RestorePreview }
    | { kind: "error"; generation: number; message: string }
  >({ kind: "idle", generation: 0 });
  const previewRef = useRef<RestorePreview | null>(null);
  const [fileIndex, readFileIndex, setFileIndex] = useChunkSafeState(0);
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [confirm, setConfirm] = useState<"cancel" | "confirm" | null>(null);
  const [notice, setNotice] = useState<string>("");

  const disposePreview = useCallback(() => {
    if (previewRef.current) {
      previewRef.current.dispose();
      previewRef.current = null;
    }
  }, []);

  useEffect(() => () => disposePreview(), [disposePreview]);

  useEffect(() => {
    if (!enabled || !checkpointService || step !== "list") return;
    let live = true;
    setListState({ kind: "loading", generation });
    setNotice("");
    void (async () => {
      const key = await checkpointService.resolveWorkspaceKey(folder);
      if (!live || !current()) return;
      if (!key) {
        setListState({ kind: "not-a-repo", generation });
        return;
      }
      const items = await checkpointService.listCheckpoints(folder);
      if (!live || !current()) return;
      setListState({ kind: "ready", generation, items });
      setListIndex((prev) => Math.min(prev, Math.max(0, items.length - 1)));
    })().catch((error: unknown) => {
      if (live && current()) setListState({ kind: "error", generation, message: errorMessage(error) });
    });
    return () => {
      live = false;
    };
  }, [enabled, checkpointService, folder, step, generation, current]);

  useEffect(() => {
    if (!enabled || !checkpointService || step !== "preview" || !activeCheckpoint) return;
    let live = true;
    disposePreview();
    setPreviewState({ kind: "loading", generation });
    setConfirm(null);
    setNotice("");
    void previewRestore({
      service: checkpointService,
      checkpointId: activeCheckpoint.id,
      cwd: folder,
      ownerSessionId: ownerRef.current,
      sessions: store.listSessions(),
      getLocalTitle: (id) => store.getSessionLocalMeta(id)?.title,
    })
      .then((res) => {
        if (!live || !current()) {
          if (res.ok) res.preview.dispose();
          return;
        }
        if (!res.ok) {
          setPreviewState({ kind: "error", generation, message: res.message });
          return;
        }
        previewRef.current = res.preview;
        setPreviewState({ kind: "ready", generation, preview: res.preview });
        setFileIndex(0);
        setSelectedPaths(new Set(res.preview.files.filter((f) => f.preselected && f.selectable).map((f) => f.path)));
      })
      .catch((error: unknown) => {
        if (live && current()) setPreviewState({ kind: "error", generation, message: errorMessage(error) });
      });
    return () => {
      live = false;
    };
  }, [
    enabled,
    checkpointService,
    folder,
    step,
    activeCheckpoint,
    generation,
    store,
    current,
    disposePreview,
    setFileIndex,
  ]);

  const items = listState.kind === "ready" && listState.generation === generation ? listState.items : [];
  const clampedListIndex = Math.min(listIndex, Math.max(0, items.length - 1));
  const preview = previewState.kind === "ready" && previewState.generation === generation ? previewState.preview : null;
  const previewFiles = preview?.files ?? [];
  const clampedFileIndex = Math.min(fileIndex, Math.max(0, previewFiles.length - 1));
  const focusedFile = previewFiles[clampedFileIndex] ?? null;

  const selectedList = useMemo(
    () => previewFiles.filter((f) => f.selectable && selectedPaths.has(f.path)).map((f) => f.path),
    [previewFiles, selectedPaths],
  );

  const runApply = (consume: () => void) => {
    if (!checkpointService || !preview || pendingRef.current) return;
    pendingRef.current = true;
    setConfirm(null);
    setNotice("Restoring local files…");
    void applyRestore({
      service: checkpointService,
      preview,
      selectedPaths: selectedList,
      cwd: folder,
      expectedOwnerSessionId: ownerRef.current,
      currentOwnerSessionId: () => store.getActiveSessionId(),
      isCurrent: () => current() && !closedRef.current && previewRef.current === preview,
      sessions: () => store.listSessions(),
      getLocalTitle: (id) => store.getSessionLocalMeta(id)?.title,
    }).then(
      (result) => {
        pendingRef.current = false;
        if (!current()) return;
        if (result.ok) {
          disposePreview();
          consume();
          closedRef.current = true;
          const count = result.restored.length;
          onComplete?.(`Restored ${count} local ${count === 1 ? "file" : "files"} (conversation history unchanged)`);
          onClose();
          return;
        }
        const detail =
          result.failed.length > 0
            ? `${result.message} Failed: ${result.failed.map((f) => `${f.path} (${f.reason})`).join(", ")}`
            : result.message;
        setNotice(`${stripTerminalControls(detail)} · press r to refresh`);
      },
      (error: unknown) => {
        pendingRef.current = false;
        if (current()) setNotice(`${stripTerminalControls(errorMessage(error))} · press r to refresh`);
      },
    );
  };

  useSafeInput(
    (input, key, controls) => {
      if (closedRef.current || !current() || pendingRef.current) return;
      const isRepeat = key.eventType === "repeat";

      if (!enabled || !checkpointService) {
        if (!isRepeat && (key.escape || (isPlainKey(key) && input === "q"))) {
          controls.consume();
          closedRef.current = true;
          onClose();
        }
        return;
      }

      if (confirm) {
        if (transitioningRef.current || isRepeat || !isPlainKey(key)) return;
        transitioningRef.current = true;
        if (key.escape || input === "q") {
          setConfirm(null);
        } else if (key.leftArrow || key.rightArrow || key.tab) {
          setConfirm(confirm === "cancel" ? "confirm" : "cancel");
        } else if (key.return) {
          if (confirm === "confirm") runApply(controls.consume);
          else setConfirm(null);
        } else {
          transitioningRef.current = false;
        }
        return;
      }

      if (!isRepeat && (key.escape || (isPlainKey(key) && input === "q"))) {
        if (step === "preview" && key.escape) {
          transitioningRef.current = true;
          disposePreview();
          setStep("list");
          setActiveCheckpoint(null);
          setPreviewState({ kind: "idle", generation });
          return;
        }
        disposePreview();
        controls.consume();
        closedRef.current = true;
        onClose();
        return;
      }

      if (!isRepeat && isPlainKey(key) && input === "r") {
        transitioningRef.current = true;
        setGeneration((g) => g + 1);
        return;
      }

      if (!isPlainKey(key)) return;
      if (step === "list") {
        if (key.upArrow || key.downArrow) {
          const delta = key.upArrow ? -1 : 1;
          if (clampedListIndex + delta >= 0 && clampedListIndex + delta < items.length) {
            transitioningRef.current = true;
          }
          setListIndex((prev) => Math.max(0, Math.min(items.length - 1, prev + delta)));
          return;
        }
        if (!isRepeat && !transitioningRef.current && (key.return || key.rightArrow)) {
          const chosen = items[clampedListIndex];
          if (chosen) {
            transitioningRef.current = true;
            setActiveCheckpoint(chosen);
            setStep("preview");
          }
        }
        return;
      }

      if (key.leftArrow && !isRepeat) {
        transitioningRef.current = true;
        disposePreview();
        setStep("list");
        setActiveCheckpoint(null);
        setPreviewState({ kind: "idle", generation });
        return;
      }
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        setFileIndex((prev) => Math.max(0, Math.min(previewFiles.length - 1, prev + delta)));
        return;
      }
      if (!transitioningRef.current && input === " ") {
        const file = previewFiles[readFileIndex()];
        if (!file) return;
        if (!file.selectable) {
          setNotice(stripTerminalControls(file.reason));
          return;
        }
        setNotice("");
        setSelectedPaths((prev) => {
          const next = new Set(prev);
          if (next.has(file.path)) next.delete(file.path);
          else next.add(file.path);
          return next;
        });
        return;
      }
      if (!isRepeat && !transitioningRef.current && key.return && preview) {
        if (preview.blockingSessions.length > 0) {
          setNotice(stripTerminalControls(formatBlockingSessionsMessage(preview.blockingSessions)));
          return;
        }
        if (selectedList.length === 0) {
          setNotice("Select at least one file with Space");
          return;
        }
        transitioningRef.current = true;
        setConfirm("cancel");
      }
    },
    { onPaste: "ignore", allowRepeat: true, singleShot: { instanceKey: instanceId } },
  );

  const compact = columns < 72 || maxHeightRows < 14;
  const width = Math.max(1, columns - (compact ? 2 : 4));
  const bodyRows = compact ? Math.max(1, maxHeightRows - 4) : Math.max(3, maxHeightRows - CHROME_ROWS);

  const hints =
    !enabled || !checkpointService
      ? shortcutHints("restoreClose")
      : step === "list"
        ? shortcutHints("restoreSelect", "restoreOpen", "restoreClose")
        : shortcutHints("restoreSelect", "restoreToggle", "restoreOpen", "restoreBack", "restoreClose");

  const title =
    step === "preview" && activeCheckpoint
      ? truncateCells(`Restore preview · ${showControls(activeCheckpoint.promptSnippet)}`, width)
      : "Restore local files";

  const frame = (body: React.ReactNode, bannerLine?: React.ReactNode) => (
    <PickerFrame condensed={compact} title={title} hint={hints} columns={columns} showSpacer={false}>
      <Text dimColor wrap="truncate-end">
        {bannerLine ?? LOCAL_ONLY_NOTE}
      </Text>
      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        {body}
      </Box>
    </PickerFrame>
  );

  if (!enabled || !checkpointService) {
    return frame(
      <Box flexDirection="column">
        <Text bold>File checkpoints are off.</Text>
        <Text wrap="wrap">Enable with /config set fileCheckpoints on or Settings &gt; Config.</Text>
        <Text dimColor wrap="wrap">
          Only local files change; ACP conversation history stays untouched.
        </Text>
      </Box>,
    );
  }

  if (step === "list") {
    if (listState.kind === "loading") return frame(<Text dimColor>Loading checkpoints…</Text>);
    if (listState.kind === "not-a-repo") {
      return frame(<Text wrap="wrap">Not a Git repository: /restore requires a Git checkout.</Text>);
    }
    if (listState.kind === "error") {
      return frame(
        <Text color={semantic.statusError} wrap="wrap">
          {stripTerminalControls(listState.message)}
        </Text>,
      );
    }
    if (items.length === 0) {
      return frame(<Text dimColor>No checkpoints captured for this checkout yet.</Text>);
    }
    const listHeight = Math.max(1, bodyRows);
    const start = Math.max(0, Math.min(clampedListIndex - Math.floor(listHeight / 2), items.length - listHeight));
    const visible = items.slice(start, start + listHeight);
    const showScroll = width > 2 && items.length > listHeight;
    const rowWidth = showScroll ? width - 1 : width;
    return frame(
      <Box flexDirection="row" width={width}>
        <Box flexDirection="column" width={rowWidth} flexShrink={0}>
          {visible.map((item, i) => {
            const idx = start + i;
            const selected = idx === clampedListIndex;
            return (
              <Text key={item.id} inverse={selected} bold={selected} wrap="truncate-end">
                {truncateCells(` ${formatCheckpointRow(item, compact)}`, rowWidth)}
              </Text>
            );
          })}
        </Box>
        {showScroll ? (
          <Scrollbar total={items.length} viewport={listHeight} offset={start} trackHeight={visible.length} />
        ) : null}
      </Box>,
    );
  }

  const confirmBanner = confirm ? (
    <Text bold>
      {confirm === "cancel"
        ? `[Cancel]  Restore ${selectedList.length} ${selectedList.length === 1 ? "file" : "files"} · local files only`
        : ` Cancel  [Restore ${selectedList.length} ${selectedList.length === 1 ? "file" : "files"}] · local files only`}
    </Text>
  ) : notice ? (
    <Text color={semantic.statusError}>{notice}</Text>
  ) : preview && preview.blockingSessions.length > 0 ? (
    <Text color={semantic.statusError}>
      {stripTerminalControls(formatBlockingSessionsMessage(preview.blockingSessions))}
    </Text>
  ) : preview?.incompleteEvidence ? (
    <Text dimColor>Incomplete tool evidence · unattributed changes left unselected · {LOCAL_ONLY_NOTE}</Text>
  ) : undefined;

  if (previewState.kind === "loading" || previewState.kind === "idle") {
    return frame(<Text dimColor>Computing restore preview…</Text>, confirmBanner);
  }
  if (previewState.kind === "error") {
    return frame(
      <Text color={semantic.statusError} wrap="wrap">
        {stripTerminalControls(previewState.message)}
      </Text>,
      confirmBanner,
    );
  }
  if (previewFiles.length === 0) {
    return frame(
      <Text dimColor>
        {preview?.incompleteEvidence
          ? "Incomplete scan. Could not verify the working tree."
          : "Working tree already matches this checkpoint."}
      </Text>,
      confirmBanner,
    );
  }

  const showDiffPane = !compact && bodyRows >= 6 && focusedFile !== null;
  const listHeight = showDiffPane ? Math.max(2, Math.min(previewFiles.length, Math.floor(bodyRows / 2))) : bodyRows;
  const diffHeight = showDiffPane ? Math.max(1, bodyRows - listHeight - 1) : 0;
  const start = Math.max(0, Math.min(clampedFileIndex - Math.floor(listHeight / 2), previewFiles.length - listHeight));
  const visibleFiles = previewFiles.slice(start, start + listHeight);
  const showScroll = width > 2 && previewFiles.length > listHeight;
  const rowWidth = showScroll ? width - 1 : width;

  return frame(
    <Box flexDirection="column">
      <Box flexDirection="row" width={width}>
        <Box flexDirection="column" width={rowWidth} flexShrink={0}>
          {visibleFiles.map((file, i) => {
            const idx = start + i;
            const focused = idx === clampedFileIndex;
            const mark = !file.selectable ? "[!]" : selectedPaths.has(file.path) ? "[x]" : "[ ]";
            const counts = formatCounts(file);
            const line = ` ${mark} ${effectTag(file.effect)} ${showControls(file.path)}${counts ? `  ${counts}` : ""}  ${file.reason}`;
            return (
              <Text key={file.path} inverse={focused} bold={focused} dimColor={!file.selectable} wrap="truncate-end">
                {truncateCells(line, rowWidth)}
              </Text>
            );
          })}
        </Box>
        {showScroll ? (
          <Scrollbar
            total={previewFiles.length}
            viewport={listHeight}
            offset={start}
            trackHeight={visibleFiles.length}
          />
        ) : null}
      </Box>
      {showDiffPane && focusedFile ? (
        <Box flexDirection="column" marginTop={0}>
          <Text dimColor>{"─".repeat(Math.min(width, 40))}</Text>
          {focusedFile.confidence === "unsafe" ? (
            <Text color={semantic.statusError} wrap="truncate-end">
              {stripTerminalControls(focusedFile.reason)}
            </Text>
          ) : focusedFile.isBinary ? (
            <Text dimColor wrap="truncate-end">
              Binary file · exact pre-turn bytes will be restored
            </Text>
          ) : (
            focusedFile.diffOps.slice(0, diffHeight).map((op, i) => (
              <Text
                key={i}
                color={op.op === "+" ? semantic.diffAdd : op.op === "-" ? semantic.diffRemove : undefined}
                dimColor={op.op === "…"}
                wrap="truncate-end"
              >
                {truncateCells(`${op.op} ${showControls(op.line)}`, width)}
              </Text>
            ))
          )}
        </Box>
      ) : null}
    </Box>,
    confirmBanner,
  );
}
