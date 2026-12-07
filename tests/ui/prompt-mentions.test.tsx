import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PromptInput } from "../../src/ui/PromptInput.js";
import type { WorkspaceEntry } from "../../src/input/workspace-files.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const stripAnsi = (text: string): string =>
  text.replace(/\x1b\[[0-9;]*m/g, "");

const SAMPLE_ENTRIES: WorkspaceEntry[] = [
  { path: "src", isDir: true },
  { path: "src/ui", isDir: true },
  { path: "src/ui/App.tsx", isDir: false },
  { path: "src/cli.ts", isDir: false },
  { path: "README.md", isDir: false },
];

async function renderPrompt(overrides?: Partial<React.ComponentProps<typeof PromptInput>>) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const listWorkspaceEntries = vi.fn(async () => SAMPLE_ENTRIES);

  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(
      React.createElement(PromptInput, {
        isTurnRunning: false,
        availableCommands: [],
        workspaceRoot: "/workspace",
        fileIcons: "off",
        listWorkspaceEntries,
        onSubmit,
        onCancel,
        onOpenSwitcher: vi.fn(),
        onOpenPicker: vi.fn(),
        ...overrides,
      }),
      { columns: 80, rows: 24 },
    );
  });

  return { instance, onSubmit, onCancel, listWorkspaceEntries };
}

async function flushAsync(ms = 35): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe("PromptInput @ mentions", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("opens dropdown on @, navigates with arrows, and completes a file with Tab/Enter without submitting", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("check @");
    });
    await flushAsync();

    const openFrame = stripAnsi(instance.lastFrame() ?? "");
    expect(openFrame).toContain("❯ src/");
    expect(openFrame).toContain("README.md");

    // Move down to README.md (index 4).
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        instance.stdin.write("\u001b[B");
      });
    }
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("❯ README.md");

    // Tab inserts @README.md  and closes dropdown without submitting.
    await act(async () => {
      instance.stdin.write("\t");
    });
    const afterTab = stripAnsi(instance.lastFrame() ?? "");
    expect(afterTab).toContain("> check @README.md ");
    expect(afterTab).not.toContain("src/cli.ts");
    expect(onSubmit).not.toHaveBeenCalled();

    // Now test Enter on a file completion.
    await act(async () => {
      instance.stdin.write("@cli");
    });
    await flushAsync();
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("❯ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\r");
    });
    const afterEnter = stripAnsi(instance.lastFrame() ?? "");
    expect(afterEnter).toContain("> check @README.md @src/cli.ts ");
    expect(afterEnter).not.toContain("❯ src/cli.ts");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("selecting a folder inserts @dir/ without trailing space and keeps dropdown open filtered to dir/*", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("@ui");
    });
    await flushAsync();

    const frame = stripAnsi(instance.lastFrame() ?? "");
    expect(frame).toContain("❯ src/ui/");

    await act(async () => {
      instance.stdin.write("\r");
    });

    const afterFolder = stripAnsi(instance.lastFrame() ?? "");
    expect(afterFolder).toContain("> @src/ui/");
    // Dropdown stays open filtered to children under src/ui/.
    expect(afterFolder).toContain("src/ui/App.tsx");
    expect(afterFolder).not.toContain("README.md");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("dismisses @ dropdown on Esc without altering text and submits plain @path text unchanged", async () => {
    const { instance, onSubmit } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("inspect @src/cli.ts");
    });
    await flushAsync();
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("❯ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\u001b");
    });
    await flushAsync();

    const afterEsc = stripAnsi(instance.lastFrame() ?? "");
    expect(afterEsc).toContain("> inspect @src/cli.ts");
    expect(afterEsc).not.toContain("❯ src/cli.ts");

    await act(async () => {
      instance.stdin.write("\r");
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith("inspect @src/cli.ts");
  });

  it("never opens dropdown for email addresses like user@domain.com", async () => {
    const { instance, listWorkspaceEntries } = await renderPrompt();

    await act(async () => {
      instance.stdin.write("email user@domain.com");
    });
    await flushAsync();

    const frame = stripAnsi(instance.lastFrame() ?? "");
    expect(frame).toContain("> email user@domain.com");
    expect(frame).not.toContain("src/cli.ts");
    expect(listWorkspaceEntries).not.toHaveBeenCalled();
  });
});
