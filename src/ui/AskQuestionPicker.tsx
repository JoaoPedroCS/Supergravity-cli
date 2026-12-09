import React, { useImperativeHandle, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AskQuestionItem } from "../types/acp.js";
import { extractPrintableInput, isSgrMouseSequence } from "./terminal.js";
import { useTerminalSize } from "./text-layout.js";
import {
  PickerFrame,
  ScrollIndicators,
  useWindowedList,
} from "./use-windowed-list.js";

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

interface AskQuestionStepProps {
  question: AskQuestionItem;
  questionIndex: number;
  questionCount: number;
  rows: number;
  otherText: string;
  setOtherText: (update: string | ((prev: string) => string)) => void;
  isEditingOther: boolean;
  setIsEditingOther: (editing: boolean) => void;
  selectedIndices: Set<number>;
  setSelectedIndices: (update: (prev: Set<number>) => Set<number>) => void;
  onAnswer: (answer: string) => void;
  onDismiss: () => void;
}

function AskQuestionStep({
  question,
  questionIndex,
  questionCount,
  rows,
  otherText,
  setOtherText,
  isEditingOther,
  setIsEditingOther,
  selectedIndices,
  setSelectedIndices,
  onAnswer,
  onDismiss,
}: AskQuestionStepProps): React.JSX.Element {
  const options = question.options;
  const otherIndex = options.length;
  const itemCount = otherIndex + 1;
  const isMultiSelect = Boolean(question.is_multi_select);
  const condensed = rows <= 16;
  const maxVisible = Math.max(1, rows - (condensed ? 3 : 6));

  const selectItem = (index: number): void => {
    if (isEditingOther) {
      if (isMultiSelect) {
        const chosen = options.filter((_, optionIndex) =>
          selectedIndices.has(optionIndex),
        );
        if (otherText.trim().length > 0) {
          chosen.push(otherText.trim());
        }
        if (chosen.length > 0) {
          onAnswer(chosen.join(", "));
        }
      } else if (otherText.length > 0) {
        onAnswer(otherText);
      }
      return;
    }

    if (isMultiSelect) {
      if (
        index === otherIndex &&
        otherText.trim().length === 0 &&
        selectedIndices.size === 0
      ) {
        setIsEditingOther(true);
        return;
      }
      const chosen = options.filter((_, optionIndex) =>
        selectedIndices.has(optionIndex),
      );
      if (otherText.trim().length > 0) {
        chosen.push(otherText.trim());
      }
      if (chosen.length > 0) {
        onAnswer(chosen.join(", "));
      }
      return;
    }

    if (index === otherIndex) {
      if (otherText.length > 0) {
        onAnswer(otherText);
      } else {
        setIsEditingOther(true);
      }
      return;
    }
    const chosen = options[index];
    if (chosen !== undefined) {
      onAnswer(chosen);
    }
  };

  const nav = useWindowedList({
    itemCount,
    maxVisible,
    initialIndex: 0,
    onSelect: selectItem,
    onCancel: onDismiss,
  });

  useInput((input, key) => {
    if (key.escape || key.return) {
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (isEditingOther) {
        setIsEditingOther(false);
      }
      return;
    }

    const printableInput = printableOtherInput(input);
    if (isEditingOther) {
      if (key.delete) {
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

    if (isMultiSelect && input === " ") {
      if (nav.selectedIndex === otherIndex) {
        setIsEditingOther(true);
      } else {
        setSelectedIndices((prev) => {
          const next = new Set(prev);
          if (next.has(nav.selectedIndex)) {
            next.delete(nav.selectedIndex);
          } else {
            next.add(nav.selectedIndex);
          }
          return next;
        });
      }
      return;
    }

    if (
      nav.selectedIndex === otherIndex &&
      printableInput &&
      !key.ctrl &&
      !key.meta
    ) {
      setIsEditingOther(true);
      setOtherText((prev) => prev + printableInput);
    }
  });

  const hint = isMultiSelect
    ? "↑/↓ Navigate · Space Toggle · Enter Confirm · Esc Dismiss"
    : "↑/↓ Navigate · Enter Select · Esc Dismiss";
  const visibleCount = Math.min(maxVisible, itemCount - nav.windowStart);

  return (
    <PickerFrame
      title={
        questionCount > 1
          ? `Question ${questionIndex + 1} of ${questionCount}`
          : "Question"
      }
      subtitle={question.question}
      hint={hint}
      condensed={condensed}
    >
      <Box flexDirection="column">
        {Array.from({ length: visibleCount }, (_, offset) => {
          const index = nav.windowStart + offset;
          const isFocused = index === nav.selectedIndex;
          if (index === otherIndex) {
            return (
              <Box key="other" flexDirection="row" gap={1}>
                <Text color={isFocused ? "magenta" : undefined} bold={isFocused}>
                  {isFocused ? "❯" : " "} Other
                  {isEditingOther || otherText.length > 0
                    ? `: ${otherText}${isEditingOther ? "▌" : ""}`
                    : ""}
                </Text>
              </Box>
            );
          }
          const option = options[index]!;
          const isChecked = selectedIndices.has(index);
          const prefix = isMultiSelect ? (isChecked ? "[x]" : "[ ]") : " ";
          return (
            <Box key={`${index}-${option}`} flexDirection="row" gap={1}>
              <Text color={isFocused ? "magenta" : undefined} bold={isFocused}>
                {isFocused ? "❯" : " "} {isMultiSelect ? `${prefix} ` : ""}
                {option}
              </Text>
            </Box>
          );
        })}
        <ScrollIndicators above={nav.above} below={nav.below} />
      </Box>
    </PickerFrame>
  );
}

export function AskQuestionPicker({
  ref,
  questions,
  onSubmit,
  onDismiss,
}: AskQuestionPickerProps): React.JSX.Element {
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<string[]>([]);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  );
  const [otherText, setOtherTextState] = useState("");
  const otherTextRef = useRef("");
  const [isEditingOther, setIsEditingOther] = useState(false);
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

  const advanceWithAnswer = (answer: string): void => {
    const nextAnswers = [...answers, answer];
    if (questionIndex + 1 < questions.length) {
      setAnswers(nextAnswers);
      setQuestionIndex((prev) => prev + 1);
      setSelectedIndices(new Set());
      setOtherText("");
      setIsEditingOther(false);
    } else {
      onSubmit(nextAnswers.join("\n"));
    }
  };

  const currentQuestion = questions[questionIndex];
  useInput(
    (_input, key) => {
      if (key.escape) {
        onDismiss();
      }
    },
    { isActive: !currentQuestion },
  );
  if (!currentQuestion) {
    return (
      <PickerFrame title="Question" condensed={rows <= 16}>
        <Text dimColor>No questions available. Press Esc to dismiss.</Text>
      </PickerFrame>
    );
  }

  return (
    <AskQuestionStep
      key={questionIndex}
      question={currentQuestion}
      questionIndex={questionIndex}
      questionCount={questions.length}
      rows={rows}
      otherText={otherText}
      setOtherText={setOtherText}
      isEditingOther={isEditingOther}
      setIsEditingOther={setIsEditingOther}
      selectedIndices={selectedIndices}
      setSelectedIndices={setSelectedIndices}
      onAnswer={advanceWithAnswer}
      onDismiss={onDismiss}
    />
  );
}
