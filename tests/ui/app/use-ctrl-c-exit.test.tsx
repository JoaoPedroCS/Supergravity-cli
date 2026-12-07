import React, { act, createRef, type RefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { Text } from "ink";
import { useCtrlCExit } from "../../../src/ui/app/use-ctrl-c-exit.js";
import type { PromptInputHandle } from "../../../src/ui/PromptInput.js";
import type { AskQuestionPickerHandle } from "../../../src/ui/AskQuestionPicker.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Harness(props: {
  overlayOpen: boolean;
  askOpen?: boolean;
  promptRef: RefObject<PromptInputHandle | null>;
  askRef: RefObject<AskQuestionPickerHandle | null>;
}): React.JSX.Element {
  const { exitNotice } = useCtrlCExit({
    exitWindowMs: 1000,
    overlayOpen: props.overlayOpen,
    askOpen: props.askOpen ?? false,
    promptRef: props.promptRef,
    askRef: props.askRef,
  });
  return <Text>{exitNotice ?? "no notice"}</Text>;
}

function refs() {
  const clear = vi.fn(() => true);
  const promptRef = createRef<PromptInputHandle>() as {
    current: PromptInputHandle | null;
  };
  promptRef.current = { clear } as unknown as PromptInputHandle;
  const askRef = createRef<AskQuestionPickerHandle>();
  return { clear, promptRef, askRef };
}

describe("useCtrlCExit draft guard", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("does not clear the prompt draft while an overlay is open and arms exit instead", async () => {
    const { clear, promptRef, askRef } = refs();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Harness overlayOpen promptRef={promptRef} askRef={askRef} />,
      );
    });
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(clear).not.toHaveBeenCalled();
    expect(instance.lastFrame()).toContain("Press Ctrl+C again to exit");
  });

  it("clears the prompt draft first when no overlay is open", async () => {
    const { clear, promptRef, askRef } = refs();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <Harness overlayOpen={false} promptRef={promptRef} askRef={askRef} />,
      );
    });
    await act(async () => {
      instance.stdin.write("\u0003");
    });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame()).toContain("no notice");
  });
});
