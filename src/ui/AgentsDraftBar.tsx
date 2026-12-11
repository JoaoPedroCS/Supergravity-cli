import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { SessionPreviewInfo } from "./AgentsHeader.js";
import { formatModeDisplay } from "./Footer.js";
import { resolveModelDisplayName } from "../domain/models.js";
import { resolveModelTheme, useTheme } from "./theme.js";
import { isSgrMouseSequence } from "./terminal.js";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface AgentsDraftBarProps {
  defaultPreview: SessionPreviewInfo;
  hint?: string | null;
  /** Controlled "hint hidden by typing" flag, so the parent can give its row back. */
  hintDismissed?: boolean;
  onHintDismissedChange?: (dismissed: boolean) => void;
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
  hint,
  hintDismissed: controlledHintDismissed,
  onHintDismissedChange,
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
  const [localHintDismissed, setLocalHintDismissed] = useState(false);
  const hintDismissed = controlledHintDismissed ?? localHintDismissed;
  const setHintDismissed = (next: boolean): void => {
    if (next === hintDismissed) return;
    if (onHintDismissedChange) {
      onHintDismissedChange(next);
    } else {
      setLocalHintDismissed(next);
    }
  };
  const draft = controlledDraft ?? localDraft;
  const setDraft = (next: string): void => {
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
  const placeholder = `New chat with ${modelName || "agy default"} · /commands to see available commands`;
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
    setHintDismissed(false);
    const shouldClear = await onSubmitPrompt(draft);
    if (shouldClear !== false) {
      setDraft("");
    }
  };

  useInput((input, key) => {
    if (key.escape) {
      if (onEscape()) return;
      if (draft.length > 0) {
        setDraft("");
        setHintDismissed(true);
      } else {
        onClose();
      }
      return;
    }

    if (key.rightArrow) {
      if (draft.length === 0) {
        onActivity();
        onActivateSelectedRow();
      }
      return;
    }

    if (key.return) {
      if (draft.trim().length > 0) {
        void submit();
      } else {
        onActivity();
        onActivateSelectedRow();
      }
      return;
    }

    if (key.backspace || key.delete) {
      if (draft.length > 0) {
        setDraft(Array.from(draft).slice(0, -1).join(""));
        setHintDismissed(true);
      }
      return;
    }

    if (
      !key.ctrl &&
      !key.meta &&
      !key.tab &&
      !key.escape &&
      !input.includes("\u001b") &&
      !isSgrMouseSequence(input)
    ) {
      const text = input.replace(CONTROL_CHARS, "");
      if (text.length > 0) {
        onActivity();
        setDraft(draft + text);
        setHintDismissed(true);
      }
    }
  });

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
        {draft.length > 0 ? (
          <Text wrap="truncate-start">{draft}</Text>
        ) : (
          <Text dimColor wrap="truncate">
            {placeholder}
          </Text>
        )}
      </Box>
      {!hintDismissed && hint ? (
        <Text color="yellow" wrap="truncate">
          {hint}
        </Text>
      ) : null}
      {showDefaults ? (
        <Box flexDirection="row" flexShrink={0} height={1} paddingX={1}>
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
        </Box>
      ) : null}
    </>
  );
});
