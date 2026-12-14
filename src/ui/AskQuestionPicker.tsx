import React, { useImperativeHandle, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import type { AskQuestionItem } from "../types/acp.js";
import { cleanTranscriptText } from "../util/terminal-text.js";
import type { KeyHint } from "./KeyHints.js";
import { KEYS } from "./shortcuts.js";
import { extractPrintableInput, isSgrMouseSequence } from "./terminal.js";
import { truncateCells, useTerminalSize, wrapCells } from "./text-layout.js";
import { useTheme } from "./theme.js";
import { PickerFrame, ScrollIndicators, useWindowedList } from "./use-windowed-list.js";
import { useChunkSafeState } from "./use-chunk-safe-state.js";

/**
 * Enter confirms only after this long with no Enter since a question appeared, so
 * type-ahead or a held key never answers it by accident.
 */
export const ASK_QUESTION_ENTER_GUARD_MS = 250;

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
  /** Rows the picker may use; defaults to the terminal height. */
  maxHeightRows?: number;
  /** Width of the picker's container; defaults to the terminal width. */
  columns?: number;
}

interface AnsweredStep {
  answer: string;
  focus: number;
  selectedIndices: Set<number>;
  otherText: string;
}

interface AskQuestionStepProps {
  question: AskQuestionItem;
  questionIndex: number;
  questionCount: number;
  rows: number;
  columns: number;
  otherText: string;
  setOtherText: (update: string | ((prev: string) => string)) => void;
  isEditingOther: boolean;
  setIsEditingOther: (editing: boolean) => void;
  selectedIndices: Set<number>;
  setSelectedIndices: (update: (prev: Set<number>) => Set<number>) => void;
  /** Row focused when the step opens (the earlier answer's row after Back). */
  initialFocus: number;
  shownAtRef: React.RefObject<number>;
  onAnswer: (answer: string, focus: number) => void;
  onBack: () => void;
  onDismiss: () => void;
}

function AskQuestionStep({
  question,
  questionIndex,
  questionCount,
  rows,
  columns,
  otherText,
  setOtherText,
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
  // Condensed: title + indicators. Framed: border, title, spacer, indicators.
  const questionWidth = columns - (condensed ? 2 : 4);
  const wrappedQuestion = wrapCells(
    cleanTranscriptText(question.question, { keepLayout: true, scope: "prose" }),
    questionWidth,
  );
  // A question taller than the rows allow is cut short so one option still shows.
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

  const [escLabel, cancel] = isEditingOther
    ? ["stop typing", () => setIsEditingOther(false)]
    : questionIndex > 0
      ? ["back", onBack]
      : ["dismiss", onDismiss];

  const selectItem = (index: number): void => {
    if (isEditingOther) {
      if (isMultiSelect) {
        const chosen = options.filter((_, optionIndex) => selectedIndices.has(optionIndex));
        if (otherText.trim().length > 0) {
          chosen.push(otherText.trim());
        }
        if (chosen.length > 0) {
          onAnswer(chosen.join(", "), index);
        }
      } else if (otherText.length > 0) {
        onAnswer(otherText, index);
      }
      return;
    }

    if (isMultiSelect) {
      if (index === otherIndex && otherText.trim().length === 0 && selectedIndices.size === 0) {
        setIsEditingOther(true);
        return;
      }
      const chosen = options.filter((_, optionIndex) => selectedIndices.has(optionIndex));
      if (otherText.trim().length > 0) {
        chosen.push(otherText.trim());
      }
      if (chosen.length > 0) {
        onAnswer(chosen.join(", "), index);
      }
      return;
    }

    if (index === otherIndex) {
      if (otherText.length > 0) {
        onAnswer(otherText, index);
      } else {
        setIsEditingOther(true);
      }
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

  useInput((input, key) => {
    const isEnter = key.return || /^[\r\n]+$/.test(input);
    if (isEnter) {
      const now = performance.now();
      if (now - shownAtRef.current < ASK_QUESTION_ENTER_GUARD_MS) {
        shownAtRef.current = now;
        return;
      }
      selectItem(nav.currentIndex());
      return;
    }
    if (key.escape) {
      nav.handleKey(input, key);
      return;
    }
    const prevFocused = nav.currentIndex();
    nav.handleKey(input, key);
    const focused = nav.currentIndex();
    if (isEditingOther && focused !== otherIndex) {
      setIsEditingOther(false);
      return;
    }
    if (focused !== prevFocused) {
      return;
    }

    const printableInput = printableOtherInput(input);
    if (isEditingOther) {
      if (key.backspace || key.delete) {
        setOtherText((prev) => prev.slice(0, -1));
        return;
      }
      if (printableInput && !key.ctrl && !key.meta) {
        setOtherText((prev) => prev + printableInput);
      }
      return;
    }

    if (isMultiSelect && input === " ") {
      if (focused === otherIndex) {
        setIsEditingOther(true);
      } else {
        setSelectedIndices((prev) => {
          const next = new Set(prev);
          if (next.has(focused)) {
            next.delete(focused);
          } else {
            next.add(focused);
          }
          return next;
        });
      }
      return;
    }

    if (focused === otherIndex && printableInput && !key.ctrl && !key.meta) {
      setIsEditingOther(true);
      setOtherText((prev) => prev + printableInput);
    }
  });

  const hint: KeyHint[] = isMultiSelect
    ? [
        { keys: KEYS.upDown, action: "navigate" },
        { keys: KEYS.space, action: "toggle" },
        { keys: KEYS.enter, action: "confirm" },
        { keys: KEYS.esc, action: escLabel },
      ]
    : [
        { keys: KEYS.upDown, action: "navigate" },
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
          if (index === otherIndex) {
            return (
              <Box key="other" flexDirection="row" gap={1}>
                <Text color={isFocused ? accent : undefined} bold={isFocused}>
                  {isFocused ? "❯" : " "} Other
                  {isEditingOther || otherText.length > 0 ? `: ${otherText}${isEditingOther ? "▌" : ""}` : ""}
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
                {isFocused ? "❯" : " "} {isMultiSelect ? `${prefix} ` : ""}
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
  questions,
  onSubmit,
  onDismiss,
  maxHeightRows,
  columns,
}: AskQuestionPickerProps): React.JSX.Element {
  const [questionIndex, setQuestionIndex] = useState(0);
  // One entry per answered question, so Back can restore what was chosen there.
  const [answered, setAnswered] = useState<AnsweredStep[]>([]);
  const [initialFocus, setInitialFocus] = useState(0);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(() => new Set());
  const [otherText, readOtherText, setOtherText] = useChunkSafeState("");
  const [isEditingOther, setIsEditingOther] = useState(false);
  const shownAtRef = useRef(performance.now());
  const terminal = useTerminalSize(columns);
  const rows = maxHeightRows ?? terminal.rows;

  useImperativeHandle(
    ref,
    () => ({
      clearOther: () => {
        if (readOtherText().length === 0) {
          return false;
        }
        setOtherText("");
        return true;
      },
    }),
    [],
  );

  const advanceWithAnswer = (answer: string, focus: number): void => {
    // Restart the guard synchronously so repeated Enter in the same input chunk
    // cannot answer the next question or double-submit the final one.
    shownAtRef.current = performance.now();
    const nextAnswered = [...answered, { answer, focus, selectedIndices, otherText: readOtherText() }];
    if (questionIndex + 1 < questions.length) {
      setAnswered(nextAnswered);
      setQuestionIndex((prev) => prev + 1);
      setInitialFocus(0);
      setSelectedIndices(new Set());
      setOtherText("");
      setIsEditingOther(false);
    } else {
      onSubmit(nextAnswered.map((step) => step.answer).join("\n"));
    }
  };

  const goBack = (): void => {
    const previous = answered.at(-1);
    if (!previous) {
      return;
    }
    shownAtRef.current = performance.now();
    setAnswered(answered.slice(0, -1));
    setQuestionIndex((prev) => prev - 1);
    setInitialFocus(previous.focus);
    setSelectedIndices(previous.selectedIndices);
    setOtherText(previous.otherText);
    setIsEditingOther(false);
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
      columns={terminal.columns}
      otherText={otherText}
      setOtherText={setOtherText}
      isEditingOther={isEditingOther}
      setIsEditingOther={setIsEditingOther}
      selectedIndices={selectedIndices}
      setSelectedIndices={setSelectedIndices}
      initialFocus={initialFocus}
      shownAtRef={shownAtRef}
      onAnswer={advanceWithAnswer}
      onBack={goBack}
      onDismiss={onDismiss}
    />
  );
}

export function AskQuestionPicker(props: AskQuestionPickerProps): React.JSX.Element {
  // Only a replacement questions array resets picker state and the Enter guard;
  // unrelated re-renders keep both intact.
  const [prevQuestions, setPrevQuestions] = useState(props.questions);
  const [generation, setGeneration] = useState(0);
  if (!Object.is(prevQuestions, props.questions)) {
    setPrevQuestions(props.questions);
    setGeneration((prev) => prev + 1);
  }
  return <AskQuestionPickerBody key={generation} {...props} />;
}
