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
});
