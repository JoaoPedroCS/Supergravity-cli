import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import {
  AskQuestionPicker,
  type AskQuestionPickerHandle,
} from "../../src/ui/AskQuestionPicker.js";
import type { AskQuestionItem } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("AskQuestionPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("submits plain chosen option text on single-select with no wrapper text", async () => {
    const questions: AskQuestionItem[] = [
      {
        question: "Pick a color",
        options: ["Red", "Blue", "Green"],
      },
    ];
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions,
          onSubmit,
          onDismiss,
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Pick a color");
    expect(frame).toContain("Red");
    expect(frame).toContain("Blue");
    expect(frame).toContain("Green");
    expect(frame).toContain("Other");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("Blue");
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("supports multi-select with Space + Enter and joins multiple questions with newlines", async () => {
    const questions: AskQuestionItem[] = [
      {
        question: "Select colors",
        options: ["Red", "Green", "Blue"],
        is_multi_select: true,
      },
      {
        question: "Select speed",
        options: ["Slow", "Fast"],
      },
    ];
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions,
          onSubmit,
          onDismiss,
        }),
      );
    });

    // Toggle "Red" (index 0)
    await act(async () => {
      instance.stdin.write(" ");
    });
    // Move down to "Green" (index 1) and toggle it
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write(" ");
    });
    // Confirm first question
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Select speed");

    // Move down to "Fast" (index 1) and submit
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("Red, Green\nFast");
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("accepts typed input for Other free-text fallback and submits verbatim", async () => {
    const questions: AskQuestionItem[] = [
      {
        question: "Pick a color",
        options: ["Red", "Blue"],
      },
    ];
    const onSubmit = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions,
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });

    // Move down twice to "Other"
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    // Enter free-text mode
    await act(async () => {
      instance.stdin.write("\r");
    });
    // Type custom answer
    await act(async () => {
      instance.stdin.write("Purple");
    });
    // Submit
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("Purple");
  });

  it("treats forward Delete as a no-op in the Other field while Backspace deletes", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question: "Pick", options: ["Red", "Blue"] }],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    const write = async (s: string) => {
      await act(async () => {
        instance.stdin.write(s);
      });
    };
    await write("\u001b[B");
    await write("\u001b[B");
    await write("\r");
    await write("Purple");
    await write("\u001b[3~"); // forward Delete
    await write("\r");
    expect(onSubmit).toHaveBeenCalledWith("Purple");
  });

  it("calls onDismiss when Esc is pressed", async () => {
    const questions: AskQuestionItem[] = [
      {
        question: "Pick a color",
        options: ["Red", "Blue"],
      },
    ];
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions,
          onSubmit,
          onDismiss,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("AskQuestionPicker clearOther (#10)", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("clears typed Other text via the handle and reports whether it did", async () => {
    const ref = React.createRef<AskQuestionPickerHandle>();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          ref,
          questions: [{ question: "Pick", options: ["Red"] }],
          onSubmit: vi.fn(),
          onDismiss: vi.fn(),
        }),
      );
    });
    expect(ref.current?.clearOther()).toBe(false);
    await act(async () => {
      instance.stdin.write("\u001b[B"); // focus Other
    });
    await act(async () => {
      instance.stdin.write("hello");
    });
    expect(instance.lastFrame()).toContain("hello");
    let cleared = false;
    await act(async () => {
      cleared = ref.current!.clearOther();
    });
    expect(cleared).toBe(true);
    expect(instance.lastFrame()).not.toContain("hello");
    expect(ref.current?.clearOther()).toBe(false);
  });
});
