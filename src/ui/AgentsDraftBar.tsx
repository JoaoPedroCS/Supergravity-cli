import React, { useLayoutEffect, useRef, useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import type { SessionPreviewInfo } from "./AgentsHeader.js";
import { formatModeDisplay } from "./Footer.js";
import { resolveModelDisplayName } from "../domain/models.js";
import { resolveModelTheme, useTheme } from "./theme.js";
import { isSgrMouseSequence } from "./terminal.js";
import { normalizeNewlines } from "./prompt-editing.js";
import { stripTerminalControls } from "../util/terminal-text.js";
import { promptPlaceholder } from "./prompt-window.js";
import { cellWidth } from "./text-layout.js";

/** Draft row chrome: round border (2) + paddingX (2) + "›" (1) + gap (1). */
const DRAFT_ROW_CHROME = 6;

export interface AgentsDraftBarProps {
  defaultPreview: SessionPreviewInfo;
  /** Terminal columns, so the command hint can pick a wording that fits. */
  columns?: number;
  hint?: string | null;
  /** Shown in place of the hint until cleared; typing does not dismiss it. */
  notice?: string | null;
  /** The hint typing dismissed, when the parent tracks it to give its row back. */
  dismissedHint?: string | null;
  onDismissedHintChange?: (hint: string | null) => void;
  /** The 1-line default mode and effort strip; dropped on short terminals. */
  showDefaults?: boolean;
  draft?: string;
  onDraftChange?: (draft: string) => void;
  onSubmitPrompt: (text: string) => boolean | void | Promise<boolean | void>;
  onActivateSelectedRow: () => void;
  onClose: () => void;
  onEscape: () => boolean;
  onActivity: () => void;
}

export const AgentsDraftBar = React.memo(function AgentsDraftBar({
  defaultPreview,
  columns = 80,
  hint,
  notice,
  dismissedHint: controlledDismissedHint,
  onDismissedHintChange,
  showDefaults = true,
  draft: controlledDraft,
  onDraftChange,
  onSubmitPrompt,
  onActivateSelectedRow,
  onClose,
  onEscape,
  onActivity,
}: AgentsDraftBarProps): React.JSX.Element {
  const [localDraft, setLocalDraft] = useState("");
  const [localDismissedHint, setLocalDismissedHint] = useState<string | null>(null);
  const dismissedHint =
    controlledDismissedHint !== undefined ? controlledDismissedHint : localDismissedHint;
  const setDismissedHint = onDismissedHintChange ?? setLocalDismissedHint;
  const dismissHint = () => setDismissedHint(hint ?? null);
  const [escArmed, setEscArmed] = useState(false);
  const draft = controlledDraft ?? localDraft;
  // Ink delivers every key of one stdin chunk before re-rendering, so edits
  // build on this ref rather than on the rendered draft.
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const setDraft = (next: string): void => {
    draftRef.current = next;
    if (onDraftChange) {
      onDraftChange(next);
    } else {
      setLocalDraft(next);
    }
  };
  const theme = useTheme();
  const defaultTheme = resolveModelTheme(defaultPreview.modelId, defaultPreview.effort, {
    colorMode: theme.colorMode,
  });
  const modelName =
    defaultPreview.modelName ??
    resolveModelDisplayName(
      defaultPreview.modelId,
      defaultPreview.availableModels ?? [],
    );
  const placeholderLead = `New chat with ${modelName || "agy default"} · `;
  const placeholder =
    placeholderLead +
    promptPlaceholder(columns - DRAFT_ROW_CHROME - cellWidth(placeholderLead));
  const modeDisplay = formatModeDisplay(
    defaultPreview.modeId,
    defaultPreview.modeName
      ? [{ id: defaultPreview.modeId, name: defaultPreview.modeName }]
      : [],
    { customColor: defaultTheme.accent, colorMode: defaultTheme.colorMode },
  );
  const effortLabel = defaultPreview.effort?.trim().toLowerCase() || "default";

  const submit = async (): Promise<void> => {
    onActivity();
    setDismissedHint(null);
    const shouldClear = await onSubmitPrompt(draftRef.current);
    if (shouldClear !== false) {
      setDraft("");
    }
  };

  const append = (text: string): void => {
    if (text.length > 0) {
      onActivity();
      setDraft(draftRef.current + text);
      dismissHint();
    }
  };

  useInput((input, key) => {
    const current = draftRef.current;
    if (key.escape) {
      if (onEscape()) return;
      if (current.length === 0) {
        onClose();
      } else if (escArmed) {
        setEscArmed(false);
        setDraft("");
        dismissHint();
      } else {
        setEscArmed(true);
      }
      return;
    }
    setEscArmed(false);

    if (key.rightArrow) {
      if (current.length === 0) {
        onActivity();
        onActivateSelectedRow();
      }
      return;
    }

    if (key.return) {
      if (current.trim().length > 0) {
        void submit();
      } else {
        onActivity();
        onActivateSelectedRow();
      }
      return;
    }

    if (key.backspace || key.delete) {
      if (current.length > 0) {
        setDraft(Array.from(current).slice(0, -1).join(""));
        dismissHint();
      }
      return;
    }

    if (
      !key.ctrl &&
      !key.meta &&
      !key.tab &&
      !input.includes("\u001b") &&
      !isSgrMouseSequence(input)
    ) {
      append(stripTerminalControls(input));
    }
  });

  usePaste((text) => {
    setEscArmed(false);
    append(stripTerminalControls(normalizeNewlines(text), { keepLayout: true }));
  });

  const escArmedNotice = (
    <Text color={theme.semantic.statusWarning} wrap="truncate">
      Esc again to clear the draft
    </Text>
  );

  return (
    <>
      <Box
        flexDirection="row"
        gap={1}
        borderStyle="round"
        borderColor={defaultTheme.accent}
        paddingX={1}
      >
        <Text color={defaultTheme.accent}>›</Text>
        {escArmed && !showDefaults ? (
          escArmedNotice
        ) : draft.length > 0 ? (
          <Text wrap="truncate-start">{draft.replaceAll("\n", "↵")}</Text>
        ) : (
          <Text dimColor wrap="truncate">
            {placeholder}
          </Text>
        )}
      </Box>
      {notice || (hint && hint !== dismissedHint) ? (
        <Text color={theme.semantic.statusWarning} wrap="truncate">
          {notice || hint}
        </Text>
      ) : null}
      {showDefaults ? (
        <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
          {escArmed ? (
            escArmedNotice
          ) : (
            <>
              <Text
                color={modeDisplay.color}
                dimColor={modeDisplay.dim}
                bold={!modeDisplay.dim}
                wrap="truncate"
              >
                {`${modeDisplay.prefix} ${modeDisplay.label}`}
              </Text>
              <Text dimColor wrap="truncate">
                {` · effort: ${effortLabel}`}
              </Text>
            </>
          )}
        </Box>
      ) : null}
    </>
  );
});
