import { useShowHints } from "./hint-preference.js";
import type { Chrome } from "../store/local-config.js";
import type { EditDraft } from "./use-external-editor.js";
import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useBoxMetrics, useInput, type DOMElement } from "ink";
import type { SessionPreviewInfo } from "./AgentsHeader.js";
import { formatModeDisplay } from "./Footer.js";
import { resolveModelDisplayName } from "../domain/models.js";
import { resolveModelTheme, useTheme } from "./theme.js";
import type { PromptAttachments } from "../types/acp.js";
import { PromptInput, type PromptInputHandle } from "./PromptInput.js";
import { promptInsets, promptPlaceholder } from "./prompt-window.js";
import { cellWidth } from "./text-layout.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

const ESC_ARMED_NOTICE = "Esc again to clear the draft";

export type AgentsDraftSubmit = (
  text: string,
  attachments?: PromptAttachments,
) => boolean | void | Promise<boolean | void>;

export interface AgentsDraftBarProps {
  chrome?: Chrome;
  defaultPreview: SessionPreviewInfo;
  /** Columns the draft box may use. */
  columns?: number;
  /** Rows the draft box (and its completion list) may take together. */
  maxRows?: number;
  /** Terminal rows, for the box's own height cap. */
  terminalRows?: number;
  hint?: string | null;
  /** Shown in place of the hint until cleared; typing does not dismiss it. */
  notice?: string | null;
  /** The hint typing dismissed, when the parent tracks it to give its row back. */
  dismissedHint?: string | null;
  onDismissedHintChange?: (hint: string | null) => void;
  /** The 1-line default mode and effort strip; dropped on short terminals. */
  showDefaults?: boolean;
  /** Draft text set from outside (a parent that keeps the draft); typing reports through `onDraftChange`. */
  draft?: string;
  onDraftChange?: (draft: string) => void;
  /** Returning false leaves the draft editable. */
  onSubmitPrompt: AgentsDraftSubmit;
  onActivateSelectedRow: () => void;
  /** ↑/↓ on an empty draft. */
  onMoveSelection: (delta: -1 | 1) => void;
  onClose: () => void;
  onEscape: () => boolean;
  onActivity: () => void;
  /** Folder `@` completes in and pasted image paths resolve against. */
  workspaceRoot?: string;
  historyEntries?: readonly string[];
  imagesSupported?: boolean;
  /** `Ctrl+G` opens the draft in the external editor. */
  editDraft?: EditDraft;
  onAttachError?: (message: string) => void;
  mouseEnabled?: boolean;
  /** The slash commands that work without a session. */
  slashFilter?: (name: string) => boolean;
  /** The draft box's measured height (it grows with a multi-line draft). */
  onBoxRowsChange?: (rows: number) => void;
}

const NO_COMMANDS: [] = [];

/**
 * The Agents view's draft: the main prompt editor (cursor, word keys, Ctrl+R, `@`, images)
 * with the view's own chrome. An empty draft hands ↑/↓/→/Enter to the session list.
 */
export const AgentsDraftBar = React.memo(function AgentsDraftBar({
  chrome = "standard",
  defaultPreview,
  columns = 80,
  maxRows,
  terminalRows,
  hint,
  notice,
  dismissedHint: controlledDismissedHint,
  onDismissedHintChange,
  showDefaults = true,
  draft,
  onDraftChange,
  onSubmitPrompt,
  onActivateSelectedRow,
  onMoveSelection,
  onClose,
  onEscape,
  onActivity,
  workspaceRoot,
  historyEntries,
  imagesSupported = false,
  editDraft,
  mouseEnabled = true,
  slashFilter,
  onBoxRowsChange,
  onAttachError,
}: AgentsDraftBarProps): React.JSX.Element {
  const boxRef = useRef<DOMElement>(null);
  const box = useBoxMetrics(boxRef);
  useEffect(() => {
    if (box.hasMeasured) onBoxRowsChange?.(box.height);
  }, [box.hasMeasured, box.height, onBoxRowsChange]);
  const [localDismissedHint, setLocalDismissedHint] = useState<string | null>(null);
  const dismissedHint = controlledDismissedHint !== undefined ? controlledDismissedHint : localDismissedHint;
  const setDismissedHint = onDismissedHintChange ?? setLocalDismissedHint;
  const [escArmed, readEscArmed, setEscArmed] = useChunkSafeState(false);
  const inputRef = useRef<PromptInputHandle>(null);
  const valueRef = useRef("");
  // External resets do not dismiss the hint.
  const syncingRef = useRef(false);
  const submittingRef = useRef(false);
  const theme = useTheme();
  const defaultTheme = resolveModelTheme(defaultPreview.modelId, defaultPreview.effort, {
    colorMode: theme.colorMode,
    background: theme.background,
    colorblind: theme.colorblind,
  });
  const modelName =
    defaultPreview.modelName ?? resolveModelDisplayName(defaultPreview.modelId, defaultPreview.availableModels ?? []);
  const placeholderLead = `New chat with ${modelName || "agy default"}`;
  const prefix = placeholderLead + " · ";
  const placeholder = useShowHints()
    ? prefix + promptPlaceholder(columns - promptInsets(chrome === "compact").total - cellWidth(prefix))
    : placeholderLead;
  const modeDisplay = formatModeDisplay(
    defaultPreview.modeId,
    defaultPreview.modeName ? [{ id: defaultPreview.modeId, name: defaultPreview.modeName }] : [],
    { customColor: defaultTheme.accent, colorMode: defaultTheme.colorMode, semantic: defaultTheme.semantic },
  );
  const effortLabel = defaultPreview.effort?.trim().toLowerCase() || "default";

  // A draft set from outside replaces the editor's text; the editor's own changes come back equal.
  useEffect(() => {
    if (draft === undefined || draft === valueRef.current) return;
    syncingRef.current = true;
    inputRef.current?.clear();
    if (draft.length > 0) inputRef.current?.restore({ text: draft });
    syncingRef.current = false;
  }, [draft]);

  // Any key but Esc disarms the "Esc again" clear.
  useInput((_input, key) => {
    if (!key.escape) setEscArmed(false);
  });

  const submit = async (text: string, attachments?: PromptAttachments): Promise<void> => {
    if (submittingRef.current) return;
    onActivity();
    setDismissedHint(null);
    submittingRef.current = true;
    const submitted = valueRef.current;
    try {
      const accepted = await (attachments ? onSubmitPrompt(text, attachments) : onSubmitPrompt(text));
      if (accepted !== false && valueRef.current === submitted) inputRef.current?.clear();
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <>
      <Box ref={boxRef} flexDirection="column" flexShrink={0}>
        <PromptInput
          chrome={chrome}
          ref={inputRef}
          clearOnSubmit={false}
          onAttachError={onAttachError}
          isTurnRunning={false}
          availableCommands={NO_COMMANDS}
          accentColor={defaultTheme.accent}
          mouseEnabled={mouseEnabled}
          columns={columns}
          {...(terminalRows !== undefined ? { rows: terminalRows } : {})}
          {...(maxRows !== undefined ? { maxRows } : {})}
          placeholder={placeholder}
          imagesSupported={imagesSupported}
          {...(editDraft ? { editDraft } : {})}
          {...(workspaceRoot !== undefined ? { workspaceRoot } : {})}
          {...(historyEntries !== undefined ? { historyEntries } : {})}
          historyArrows={false}
          {...(slashFilter ? { slashFilter } : {})}
          {...(escArmed ? { borderLabel: { text: ESC_ARMED_NOTICE, color: theme.semantic.statusWarning } } : {})}
          onSubmit={(text, attachments) => void submit(text, attachments)}
          // A new session has no running turn: force-send is a plain send.
          onForceSend={(text, attachments) => {
            if (text.trim().length > 0 || attachments) void submit(text, attachments);
          }}
          onSubmitEmpty={() => {
            if (submittingRef.current) return;
            onActivity();
            onActivateSelectedRow();
          }}
          onCancel={() => {}}
          onOpenSwitcher={() => {}}
          onIdleNavigate={(direction) => {
            onActivity();
            if (direction === "right") onActivateSelectedRow();
            else onMoveSelection(direction === "up" ? -1 : 1);
            return true;
          }}
          onEscapeIdle={() => {
            if (onEscape()) return;
            if (valueRef.current.length === 0) {
              onClose();
            } else if (readEscArmed()) {
              setEscArmed(false);
              inputRef.current?.clear();
            } else {
              setEscArmed(true);
            }
          }}
          onValueChange={(value) => {
            valueRef.current = value;
            onDraftChange?.(value);
            if (syncingRef.current) return;
            onActivity();
            setEscArmed(false);
            if (value.length > 0) setDismissedHint(hint ?? null);
          }}
        />
      </Box>
      {notice || (hint && hint !== dismissedHint) ? (
        <Text color={theme.semantic.statusWarning} wrap="truncate">
          {notice || hint}
        </Text>
      ) : null}
      {showDefaults ? (
        <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
          <Text color={modeDisplay.color} dimColor={modeDisplay.dim} bold={!modeDisplay.dim} wrap="truncate">
            {`${modeDisplay.prefix} ${modeDisplay.label}`}
          </Text>
          <Text dimColor wrap="truncate">
            {` · effort: ${effortLabel}`}
          </Text>
        </Box>
      ) : null}
    </>
  );
});
