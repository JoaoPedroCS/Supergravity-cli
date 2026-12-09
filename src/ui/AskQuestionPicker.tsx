import React, { useImperativeHandle, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AskQuestionItem } from "../types/acp.js";
import { extractPrintableInput, isSgrMouseSequence } from "./terminal.js";
import { PickerFrame } from "./use-windowed-list.js";
import { useTerminalSize } from "./text-layout.js";

function printableOtherInput(input: string): string {
  if (isSgrMouseSequence(input)) {
    return "";
  }
  return extractPrintableInput(input).replace(/\[<\d+;\d+;\d+[Mm]/g, "");
}

export interface AskQuestionPickerHandle {
  /** Clear the typed "Other" text; returns true when there was text to clear. */
  clearOther(): boolean;
}

export interface AskQuestionPickerProps {
  ref?: React.Ref<AskQuestionPickerHandle>;
  questions: AskQuestionItem[];
  onSubmit: (answerText: string) => void;
  onDismiss: () => void;
}

/**
 * Render an interactive single/multi-select picker for `ask_question` tool calls.
 */
export function AskQuestionPicker({
  ref,
  questions,
  onSubmit,
  onDismiss,
}: AskQuestionPickerProps): React.JSX.Element {
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<string[]>([]);
  const [cursorIndex, setCursorIndex] = useState(0);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  );
  const [otherText, setOtherTextState] = useState("");
  const otherTextRef = useRef("");
  const { rows } = useTerminalSize();
  const setOtherText = (update: string | ((prev: string) => string)): void => {
    const next =
      typeof update === "function" ? update(otherTextRef.current) : update;
    otherTextRef.current = next;
    setOtherTextState(next);
  };
  useImperativeHandle(
    ref,
    () => ({
      clearOther: () => {
        if (otherTextRef.current.length === 0) {
          return false;
        }
        otherTextRef.current = "";
        setOtherTextState("");
        return true;
      },
    }),
    [],
  );
  const [isEditingOther, setIsEditingOther] = useState(false);

  const currentQuestion = questions[questionIndex];
  const options = currentQuestion?.options ?? [];
  const otherIndex = options.length;
  const totalItems = options.length + 1;
  const isMultiSelect = Boolean(currentQuestion?.is_multi_select);

  const advanceWithAnswer = (answer: string): void => {
    const nextAnswers = [...answers, answer];
    if (questionIndex + 1 < questions.length) {
      setAnswers(nextAnswers);
      setQuestionIndex((prev) => prev + 1);
      setCursorIndex(0);
      setSelectedIndices(new Set());
      setOtherText("");
      setIsEditingOther(false);
    } else {
      onSubmit(nextAnswers.join("\n"));
    }
  };

  useInput((input, key) => {
    if (key.escape) {
      onDismiss();
      return;
    }

    if (!currentQuestion) {
      return;
    }

    const printableInput = printableOtherInput(input);
    if (isEditingOther) {
      if (key.return) {
        if (isMultiSelect) {
          const chosen = options.filter((_, idx) => selectedIndices.has(idx));
          if (otherText.trim().length > 0) {
            chosen.push(otherText.trim());
          }
          if (chosen.length > 0) {
            advanceWithAnswer(chosen.join(", "));
          }
        } else if (otherText.length > 0) {
          advanceWithAnswer(otherText);
        }
        return;
      }

      if (key.upArrow) {
        setIsEditingOther(false);
        setCursorIndex((otherIndex - 1 + totalItems) % totalItems);
        return;
      }

      if (key.downArrow) {
        setIsEditingOther(false);
        setCursorIndex((otherIndex + 1) % totalItems);
        return;
      }

      if (key.delete) {
        // No cursor in this field: forward Delete has nothing to delete.
        return;
      }

      if (key.backspace) {
        setOtherText((prev) => prev.slice(0, -1));
        return;
      }

      if (printableInput && !key.ctrl && !key.meta) {
        setOtherText((prev) => prev + printableInput);
      }
      return;
    }

    if (key.upArrow) {
      setCursorIndex((prev) => (prev - 1 + totalItems) % totalItems);
      return;
    }

    if (key.downArrow) {
      setCursorIndex((prev) => (prev + 1) % totalItems);
      return;
    }

    if (isMultiSelect && input === " ") {
      if (cursorIndex === otherIndex) {
        setIsEditingOther(true);
      } else {
        setSelectedIndices((prev) => {
          const next = new Set(prev);
          if (next.has(cursorIndex)) {
            next.delete(cursorIndex);
          } else {
            next.add(cursorIndex);
          }
          return next;
        });
      }
      return;
    }

    if (key.return) {
      if (isMultiSelect) {
        if (
          cursorIndex === otherIndex &&
          otherText.trim().length === 0 &&
          selectedIndices.size === 0
        ) {
          setIsEditingOther(true);
          return;
        }
        const chosen = options.filter((_, idx) => selectedIndices.has(idx));
        if (otherText.trim().length > 0) {
          chosen.push(otherText.trim());
        }
        if (chosen.length > 0) {
          advanceWithAnswer(chosen.join(", "));
        }
        return;
      }

      if (cursorIndex === otherIndex) {
        if (otherText.length > 0) {
          advanceWithAnswer(otherText);
        } else {
          setIsEditingOther(true);
        }
        return;
      }

      const chosen = options[cursorIndex];
      if (chosen !== undefined) {
        advanceWithAnswer(chosen);
      }
      return;
    }

    if (cursorIndex === otherIndex && printableInput && !key.ctrl && !key.meta) {
      setIsEditingOther(true);
      setOtherText((prev) => prev + printableInput);
    }
  });

  if (!currentQuestion) {
    return (
      <PickerFrame title="Question" condensed={rows <= 16}>
        <Text dimColor>No questions available. Press Esc to dismiss.</Text>
      </PickerFrame>
    );
  }

  const hint = isMultiSelect
    ? "↑/↓ Navigate · Space Toggle · Enter Confirm · Esc Dismiss"
    : "↑/↓ Navigate · Enter Select · Esc Dismiss";

  return (
    <PickerFrame
      title={
        questions.length > 1
          ? `Question ${questionIndex + 1} of ${questions.length}`
          : "Question"
      }
      subtitle={currentQuestion.question}
      hint={hint}
      condensed={rows <= 16}
    >
      <Box flexDirection="column" marginTop={rows <= 16 ? 0 : 1}>
        {options.map((opt, index) => {
          const isFocused = index === cursorIndex;
          const isChecked = selectedIndices.has(index);
          const prefix = isMultiSelect ? (isChecked ? "[x]" : "[ ]") : " ";
          return (
            <Box key={`${index}-${opt}`} flexDirection="row" gap={1}>
              <Text color={isFocused ? "magenta" : undefined} bold={isFocused}>
                {isFocused ? "❯" : " "} {isMultiSelect ? `${prefix} ` : ""}
                {opt}
              </Text>
            </Box>
          );
        })}

        <Box flexDirection="row" gap={1}>
          <Text
            color={cursorIndex === otherIndex ? "magenta" : undefined}
            bold={cursorIndex === otherIndex}
          >
            {cursorIndex === otherIndex ? "❯" : " "} Other
            {isEditingOther || otherText.length > 0
              ? `: ${otherText}${isEditingOther ? "▌" : ""}`
              : ""}
          </Text>
        </Box>
      </Box>
    </PickerFrame>
  );
}
