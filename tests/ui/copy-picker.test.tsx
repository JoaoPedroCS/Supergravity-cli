import React, { act } from "react";
import { Box } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { CopyPicker } from "../../src/ui/CopyPicker.js";
import type { CopyTarget } from "../../src/ui/copy-targets.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_TARGETS: CopyTarget[] = [
  {
    id: "r-0",
    kind: "response",
    label: "Last response",
    preview: "Here is the answer...",
    text: "Here is the answer...",
  },
  {
    id: "c-1",
    kind: "code",
    label: "Code block #1 (ts)",
    preview: "const x = 1;",
    text: "const x = 1;",
  },
  {
    id: "r-1",
    kind: "response",
    label: "Previous reply #2",
    preview: "Earlier reply",
    text: "Earlier reply",
  },
];

describe("CopyPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders targets and selects second item with Down + Enter", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(CopyPicker, {
          targets: SAMPLE_TARGETS,
          onSelect,
          onClose,
        }),
        { columns: 80, rows: 24 },
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Last response");
    expect(frame).toContain("Code block #1 (ts)");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(SAMPLE_TARGETS[1]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Esc without selecting", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(CopyPicker, {
          targets: SAMPLE_TARGETS,
          onSelect,
          onClose,
        }),
        { columns: 80, rows: 24 },
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("fits in a 12-row terminal without vertical or horizontal overflow", async () => {
    const manyTargets: CopyTarget[] = Array.from({ length: 10 }, (_, i) => ({
      id: `t-${i}`,
      kind: "response",
      label: `Target #${i + 1}`,
      preview: "A very long preview line that should truncate cleanly on narrow terminals",
      text: `body ${i + 1}`,
    }));
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { flexDirection: "column", width: 45 },
          React.createElement(CopyPicker, {
            targets: manyTargets,
            maxHeightRows: 6,
            onSelect: vi.fn(),
            onClose: vi.fn(),
          }),
        ),
      );
    });

    const lines = (instance.lastFrame() ?? "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(6);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(45);
    }
  });
});
