import React, { useImperativeHandle, useRef, useState } from "react";
import { Box, Text, type Key } from "ink";
import type { AskQuestionItem } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import { useSafeInput } from "./input-adapter.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { truncateCells, useTerminalSize, wrapCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { parseHotkeyDigit } from "./windowed-list.js";
import { splitTrailingEnter } from "./prompt-keys.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";
import { useSingleLineInput, type SingleLineInput } from "./use-single-line-input.js";

export const ASK_QUESTION_ENTER_GUARD_MS = 250;

export interface AskQuestionPickerHandle {
  clearOther(): boolean;
}

export interface AskQuestionPickerProps {
  ref?: React.Ref<AskQuestionPickerHandle>;
  questionId?: string;
  questions: AskQuestionItem[];
  onSubmit: (answerText: string, questionId?: string) => void;
  onDismiss: (questionId?: string) => void;
  maxHeightRows?: number;
  columns?: number;
}

interface AnsweredStep {
  answer: string;
  focus: number;
  selectedIndices: Set<number>;
  otherText: string;
}

interface AskQuestionStepProps {
  readDraft: () => Pick<AnsweredStep, "otherText" | "selectedIndices"> & { editing: boolean };
  question: AskQuestionItem;
  questionIndex: number;
  questionCount: number;
  rows: number;
  columns: number;
  otherInput: SingleLineInput;
  isEditingOther: boolean;
  setIsEditingOther: (editing: boolean) => void;
  selectedIndices: Set<number>;
  setSelectedIndices: (update: (prev: Set<number>) => Set<number>) => void;
  initialFocus: number;
  shownAtRef: React.RefObject<number>;
  onAnswer: (answer: string, focus: number) => void;
  onBack: () => void;
  onDismiss: () => void;
}

function AskQuestionStep({
  readDraft,
  question,
  questionIndex,
  questionCount,
  rows,
  columns,
  otherInput,
  isEditingOther,
  setIsEditingOther,
  selectedIndices,
  setSelectedIndices,
  initialFocus,
  shownAtRef,
  onAnswer,
  onBack,
  onDismiss,
}: AskQuestionStepProps): React.JSX.Element {
  const { accent } = useTheme();
  const options = question.options;
  const otherIndex = options.length;
  const itemCount = otherIndex + 1;
  const isMultiSelect = Boolean(question.is_multi_select);
  const condensed = rows <= 16;
  const questionWidth = columns - (condensed ? 2 : 4);
  const wrappedQuestion = wrapCells(
    cleanTranscriptText(question.question, { keepLayout: true, scope: "prose" }),
    questionWidth,
  );
  const maxQuestionLines = Math.max(1, rows - (condensed ? 2 : 5) - 1);
  const questionLines =
    wrappedQuestion.length <= maxQuestionLines
      ? wrappedQuestion
      : [
          ...wrappedQuestion.slice(0, maxQuestionLines - 1),
          truncateCells(wrappedQuestion.slice(maxQuestionLines - 1).join(" "), questionWidth),
        ];
  const chromeRows = (condensed ? 2 : 5) + questionLines.length;
  const maxVisible = Math.max(1, rows - chromeRows);

  const escLabel = isEditingOther ? "stop typing" : questionIndex > 0 ? "back" : "dismiss";
  const cancel = () => {
    if (readDraft().editing) setIsEditingOther(false);
    else if (questionIndex > 0) onBack();
    else onDismiss();
  };

  const selectItem = (index: number): void => {
    const { editing, otherText: text, selectedIndices: selected } = readDraft();
    if (isMultiSelect) {
      const chosen = options.filter((_, optionIndex) => selected.has(optionIndex));
      if (text.trim()) chosen.push(text.trim());
      if (chosen.length > 0) onAnswer(chosen.join(", "), index);
      else if (index === otherIndex) setIsEditingOther(true);
      return;
    }
    if (editing || index === otherIndex) {
      if (text.length > 0) onAnswer(text, index);
      else setIsEditingOther(true);
      return;
    }
    const chosen = options[index];
    if (chosen !== undefined) {
      onAnswer(chosen, index);
    }
  };

  const nav = useWindowedList({
    itemCount,
    maxVisible,
    initialIndex: initialFocus,
    listen: false,
    onSelect: selectItem,
    onCancel: cancel,
  });

  const toggleOption = (index: number): void => {
    if (index === otherIndex) {
      setIsEditingOther(true);
    } else {
      setSelectedIndices((prev) => {
        const next = new Set(prev);
        if (next.has(index)) {
          next.delete(index);
        } else {
          next.add(index);
        }
        return next;
      });
    }
  };

  const edit = (input: string, key: Key, allowHotkeys: boolean) => {
    if (key.escape) {
      nav.handleKey(input, key);
      return;
    }
    const prevFocused = nav.currentIndex();
    nav.handleKey(input, key);
    const focused = nav.currentIndex();
    if (readDraft().editing && focused !== otherIndex) {
      setIsEditingOther(false);
      return;
    }
    if (focused !== prevFocused) {
      return;
    }

    if (readDraft().editing) {
      otherInput.handleKey(input, key);
      return;
    }

    const digitOffset = allowHotkeys ? parseHotkeyDigit(input, key) : null;
    if (digitOffset !== null) {
      const now = performance.now();
      if (now - shownAtRef.current < ASK_QUESTION_ENTER_GUARD_MS) {
        shownAtRef.current = now;
        return;
      }
      const windowStart = nav.currentWindowStart();
      const visible = Math.min(maxVisible, itemCount - windowStart);
      if (digitOffset >= visible) {
        return;
      }
      const targetIndex = windowStart + digitOffset;
      nav.select(targetIndex);
      if (isMultiSelect) {
        toggleOption(targetIndex);
      } else {
        selectItem(targetIndex);
      }
      return;
    }

    if (isMultiSelect && input === " ") {
      if (key.eventType === "repeat") {
        return;
      }
      toggleOption(focused);
      return;
    }

    if (focused === otherIndex && !key.ctrl && !key.meta && !key.super && !key.hyper && otherInput.insertText(input)) {
      setIsEditingOther(true);
    }
  };

  useSafeInput(
    (input, key) => {
      const typed = splitTrailingEnter(input);
      if (typed !== null) edit(typed, key, false);
      else if (!key.return && !/^[\r\n]+$/.test(input)) return edit(input, key, true);

      if (key.eventType === "repeat") {
        return;
      }
      const now = performance.now();
      if (now - shownAtRef.current < ASK_QUESTION_ENTER_GUARD_MS) {
        shownAtRef.current = now;
        return;
      }
      selectItem(nav.currentIndex());
    },
    {
      allowRepeat: true,
      onPaste: (text) => {
        if (readDraft().editing) {
          otherInput.insertText(text);
        }
      },
    },
  );

  const hint: KeyHint[] = isMultiSelect
    ? [
        { keys: KEYS.upDown, action: "navigate" },
        { keys: KEYS.space, action: "toggle" },
        ...(isEditingOther ? [] : [{ keys: KEYS.digits, action: "toggle" }]),
        { keys: KEYS.enter, action: "confirm" },
        { keys: KEYS.esc, action: escLabel },
      ]
    : [
        { keys: KEYS.upDown, action: "navigate" },
        ...(isEditingOther ? [] : [{ keys: KEYS.digits, action: "select" }]),
        { keys: KEYS.enter, action: "select" },
        { keys: KEYS.esc, action: escLabel },
      ];
  const visibleCount = Math.min(maxVisible, itemCount - nav.windowStart);

  return (
    <PickerFrame
      title={questionCount > 1 ? `Question ${questionIndex + 1} of ${questionCount}` : "Question"}
      essentialHints={hint}
      columns={columns}
      condensed={condensed}
    >
      {questionLines.map((line, index) => (
        <Text key={index}>{line}</Text>
      ))}
      <Box flexDirection="column">
        {Array.from({ length: visibleCount }, (_, offset) => {
          const index = nav.windowStart + offset;
          const isFocused = index === nav.selectedIndex;
          const digitPrefix = offset < 9 ? `${offset + 1}. ` : "";
          if (index === otherIndex) {
            const { parts, value } = otherInput;
            return (
              <Box key="other" flexDirection="row" gap={1}>
                <Text color={isFocused ? accent : undefined} bold={isFocused}>
                  {isFocused ? "❯" : " "} {digitPrefix}Other
                  {isEditingOther || value.length > 0 ? (
                    <>
                      {`: `}
                      {isEditingOther && !parts.atEnd ? (
                        <>
                          {parts.before}
                          <Text inverse>{parts.atCursor}</Text>
                          {parts.after}
                        </>
                      ) : (
                        `${value}${isEditingOther ? "▌" : ""}`
                      )}
                    </>
                  ) : (
                    ""
                  )}
                </Text>
              </Box>
            );
          }
          const option = options[index]!;
          const isChecked = selectedIndices.has(index);
          const prefix = isMultiSelect ? (isChecked ? "[x]" : "[ ]") : " ";
          return (
            <Box key={`${index}-${option}`} flexDirection="row" gap={1}>
              <Text color={isFocused ? accent : undefined} bold={isFocused}>
                {isFocused ? "❯" : " "} {digitPrefix}
                {isMultiSelect ? `${prefix} ` : ""}
                {cleanTranscriptText(option, { scope: "prose" })}
              </Text>
            </Box>
          );
        })}
        <ScrollIndicators above={nav.above} below={nav.below} />
      </Box>
    </PickerFrame>
  );
}

function AskQuestionPickerBody({
  ref,
  questionId,
  questions,
  onSubmit,
  onDismiss,
  maxHeightRows,
  columns,
}: AskQuestionPickerProps): React.JSX.Element {
  const [answered, readAnswered, setAnswered] = useChunkSafeState<AnsweredStep[]>([]);
  const questionIndex = answered.length;
  const [initialFocus, setInitialFocus] = useState(0);
  const [selectedIndices, readSelected, setSelectedIndices] = useChunkSafeState(new Set<number>());
  const otherInput = useSingleLineInput();
  const [isEditingOther, readEditing, setIsEditingOther] = useChunkSafeState(false);
  const shownAtRef = useRef(performance.now());
  const terminal = useTerminalSize(columns);
  const rows = maxHeightRows ?? terminal.rows;

  useImperativeHandle(
    ref,
    () => ({
      clearOther: () => {
        if (otherInput.readValue().length === 0) {
          return false;
        }
        otherInput.clear();
        return true;
      },
    }),
    [otherInput.readValue, otherInput.clear],
  );

  const advanceWithAnswer = (answer: string, focus: number): void => {
    // Restart the guard synchronously so repeated Enter in the same input chunk
    // cannot answer the next question or double-submit the final one.
    shownAtRef.current = performance.now();
    const nextAnswered = [
      ...answered,
      { answer, focus, selectedIndices: readSelected(), otherText: otherInput.readValue() },
    ];
    if (questionIndex + 1 < questions.length) {
      setAnswered(nextAnswered);
      setInitialFocus(0);
      setSelectedIndices(new Set());
      otherInput.clear();
      setIsEditingOther(false);
    } else {
      const answerText = nextAnswered.map((step) => step.answer).join("\n");
      if (questionId !== undefined) {
        onSubmit(answerText, questionId);
      } else {
        onSubmit(answerText);
      }
    }
  };

  const dismissCurrent = (): void => {
    if (questionId !== undefined) {
      onDismiss(questionId);
    } else {
      onDismiss();
    }
  };

  const goBack = (): void => {
    const history = readAnswered();
    const previous = history.at(-1);
    if (!previous) {
      return;
    }
    shownAtRef.current = performance.now();
    setAnswered(history.slice(0, -1));
    setInitialFocus(previous.focus);
    setSelectedIndices(previous.selectedIndices);
    otherInput.setValue(previous.otherText);
    setIsEditingOther(false);
  };

  const currentQuestion = questions[questionIndex];
  useSafeInput(
    (_input, key) => {
      if (key.escape) {
        dismissCurrent();
      }
    },
    { isActive: !currentQuestion, onPaste: "ignore" },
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
      readDraft={() => ({ otherText: otherInput.readValue(), selectedIndices: readSelected(), editing: readEditing() })}
      question={currentQuestion}
      questionIndex={questionIndex}
      questionCount={questions.length}
      rows={rows}
      columns={terminal.columns}
      otherInput={otherInput}
      isEditingOther={isEditingOther}
      setIsEditingOther={setIsEditingOther}
      selectedIndices={selectedIndices}
      setSelectedIndices={setSelectedIndices}
      initialFocus={initialFocus}
      shownAtRef={shownAtRef}
      onAnswer={advanceWithAnswer}
      onBack={goBack}
      onDismiss={dismissCurrent}
    />
  );
}

export function AskQuestionPicker(props: AskQuestionPickerProps): React.JSX.Element {
  const [prevQuestions, setPrevQuestions] = useState(props.questions);
  const [generation, setGeneration] = useState(0);
  if (!Object.is(prevQuestions, props.questions)) {
    setPrevQuestions(props.questions);
    setGeneration((prev) => prev + 1);
  }
  return <AskQuestionPickerBody key={generation} {...props} />;
}
