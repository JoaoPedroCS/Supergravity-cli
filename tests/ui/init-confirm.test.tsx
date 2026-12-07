import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { InitConfirm, INIT_PROMPT } from "../../src/ui/InitConfirm.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("InitConfirm", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("exports a non-empty INIT_PROMPT mentioning AGENTS.md", () => {
    expect(INIT_PROMPT.length).toBeGreaterThan(20);
    expect(INIT_PROMPT).toContain("AGENTS.md");
  });

  it("renders the overwrite confirmation prompt", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(InitConfirm, {
          onConfirm: vi.fn(),
          onClose: vi.fn(),
        }),
        { columns: 80, rows: 10 },
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("AGENTS.md already exists. Update it with /init? y/N");
    expect(frame).toContain("y Update · n/Esc Cancel");
  });

  it("pressing y calls onConfirm once and closes", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(InitConfirm, { onConfirm, onClose }),
        { columns: 80, rows: 10 },
      );
    });

    await act(async () => {
      instance.stdin.write("y");
    });
    await act(async () => {
      instance.stdin.write("y");
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("pressing n calls onClose without calling onConfirm", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(InitConfirm, { onConfirm, onClose }),
        { columns: 80, rows: 10 },
      );
    });

    await act(async () => {
      instance.stdin.write("n");
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("pressing Enter calls onClose without calling onConfirm", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(InitConfirm, { onConfirm, onClose }),
        { columns: 80, rows: 10 },
      );
    });

    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("pressing Esc calls onClose without calling onConfirm", async () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(InitConfirm, { onConfirm, onClose }),
        { columns: 80, rows: 10 },
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
