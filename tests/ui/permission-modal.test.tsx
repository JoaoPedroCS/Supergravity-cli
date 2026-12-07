import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PermissionModal } from "../../src/ui/PermissionModal.js";
import type { PendingPermission } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makePermission(
  overrides: Partial<PendingPermission> = {},
): PendingPermission {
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
      { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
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

  it("renders dynamic options from permission.options and tool metadata", async () => {
    const permission = makePermission();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission,
          onSelect: vi.fn(),
          onCancel: vi.fn(),
        }),
      );
    });

    const frame = instance.lastFrame() ?? "";
    expect(frame).toContain("Run shell command");
    expect(frame).toContain("run_command");
    expect(frame).toContain("npm test");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("Allow always");
    expect(frame).toContain("Reject once");
    expect(frame).toContain("Reject always");
  });

  it("navigates with Down arrow and calls onSelect(options[1].optionId) on Enter", async () => {
    const permission = makePermission();
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission,
          onSelect,
          onCancel,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b[B");
    });
    await act(async () => {
      instance.stdin.write("\r");
    });

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("allow_always");
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("calls onCancel when Esc is pressed", async () => {
    const permission = makePermission();
    const onSelect = vi.fn();
    const onCancel = vi.fn();

    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(
        React.createElement(PermissionModal, {
          permission,
          onSelect,
          onCancel,
        }),
      );
    });

    await act(async () => {
      instance.stdin.write("\u001b");
      await new Promise((resolve) => setTimeout(resolve, 35));
    });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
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
    const compact = (instance.lastFrame() ?? "").replace(/[│\s]/g, "");
    expect(compact).toContain(longCommand.replace(/\s/g, ""));
    expect(compact).toContain("&&rm-rf/tmp/danger");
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
});

describe("PermissionModal narrow width", () => {
  it("renders exactly the rows the layout budget counts at 50 columns", async () => {
    const { Box } = await import("ink");
    const { permissionModalRows } = await import("../../src/ui/app/use-layout-budget.js");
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

  it("counts wrapped title rows at narrow columns without truncating", async () => {
    const { permissionModalRows } = await import("../../src/ui/app/use-layout-budget.js");
    const shortPerm = makePermission({ title: "Run command", rawInput: undefined });
    const longTitle = "Run ".repeat(25).trim();
    expect(longTitle.length).toBeGreaterThanOrEqual(99);
    const longPerm = makePermission({ title: longTitle, rawInput: undefined });
    const shortRows = permissionModalRows(shortPerm, 0, 3, 50);
    const longRows = permissionModalRows(longPerm, 0, 3, 50);
    expect(longRows).toBeGreaterThanOrEqual(shortRows + 1);
  });
});
