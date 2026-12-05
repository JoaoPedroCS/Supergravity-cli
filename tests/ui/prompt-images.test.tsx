import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { PromptInput, type PromptInputProps } from "../../src/ui/PromptInput.js";
import { ClipboardImageError } from "../../src/input/clipboard.js";
import type { PromptImage } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const CTRL_V = "\u0016";
const PNG_A: PromptImage = { data: "QUFB", mimeType: "image/png" };
const PNG_B: PromptImage = { data: "QkJC", mimeType: "image/png" };

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

async function renderInput(overrides: Partial<PromptInputProps> = {}) {
  const props: PromptInputProps = {
    isTurnRunning: false,
    availableCommands: [],
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    onOpenSwitcher: vi.fn(),
    onOpenPicker: vi.fn(),
    imagesSupported: true,
    onAttachError: vi.fn(),
    ...overrides,
  };
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(PromptInput, props));
  });
  const type = async (text: string) => {
    await act(async () => {
      instance.stdin.write(text);
    });
  };
  return { instance, props, type };
}

describe("PromptInput image attachments (Ctrl+V)", () => {
  it("pastes a clipboard image as an [Image #N] chip and sends it with the stripped text", async () => {
    const images = [PNG_A, PNG_B];
    const readClipboardImage = vi.fn(async () => images.shift()!);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("compare ");
    await type(CTRL_V);
    await type("with ");
    await type(CTRL_V);

    expect(readClipboardImage).toHaveBeenCalledTimes(2);
    expect(instance.lastFrame()).toContain("compare [Image #1] with [Image #2]");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("compare with", {
      images: [PNG_A, PNG_B],
      displayText: "compare [Image #1] with [Image #2] ",
    });
    expect(instance.lastFrame()).not.toContain("[Image #");
  });

  it("sends an image on its own and restarts the numbering for the next prompt", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type(CTRL_V);
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("", {
      images: [PNG_A],
      displayText: "[Image #1] ",
    });

    await type(CTRL_V);
    expect(instance.lastFrame()).toContain("[Image #1]");
  });

  it("Backspace on the chip removes the whole chip and its image", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("look ");
    await type(CTRL_V);
    await type("\u007f"); // the trailing space after the chip
    await type("\u007f"); // the chip itself
    expect(instance.lastFrame()).not.toContain("[Image");
    expect(instance.lastFrame()).toContain("look");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look ");
  });

  it("moves the cursor over a chip as one unit so text can't be typed inside it", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("look ");
    await type(CTRL_V);
    await type("\u001b[D"); // over the trailing space
    await type("\u001b[D"); // over the whole chip
    await type("x");
    expect(instance.lastFrame()).toContain("look x[Image #1]");
    await type("\u001b[C"); // over the whole chip again
    await type("y");
    expect(instance.lastFrame()).toContain("look x[Image #1]y");

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look xy", {
      images: [PNG_A],
      displayText: "look x[Image #1]y ",
    });
  });

  it("treats typed [Image #N] text as plain text, never as the attached chip", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { props, type } = await renderInput({ readClipboardImage });

    await type(CTRL_V);
    await type("vs [Image #1]");
    await type("\u007f"); // deletes the typed "]" only, not the attached image
    await type("]");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("vs [Image #1]", {
      images: [PNG_A],
      displayText: "[Image #1] vs [Image #1]",
    });
  });

  it("does not attach anything when agy lacks image support", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({
      readClipboardImage,
      imagesSupported: false,
    });

    await type(CTRL_V);
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(props.onAttachError).toHaveBeenCalledWith("Images aren't supported by this agy version");
    expect(instance.lastFrame()).not.toContain("[Image");
  });

  it("reports clipboard errors without touching the input", async () => {
    const readClipboardImage = vi.fn(async () => {
      throw new ClipboardImageError("No image in the clipboard");
    });
    const { instance, props, type } = await renderInput({ readClipboardImage });

    await type("hi");
    await type(CTRL_V);
    await vi.waitFor(() => {
      expect(props.onAttachError).toHaveBeenCalledWith("No image in the clipboard");
    });
    expect(instance.lastFrame()).toContain("hi");
    expect(instance.lastFrame()).not.toContain("[Image");
  });
});

describe("PromptInput pasted image paths", () => {
  let dir: string;
  let shot: string;
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]);

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeShot(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-paste-"));
    shot = path.join(dir, "my shot.png");
    fs.writeFileSync(shot, bytes);
  }

  const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;

  it("attaches a bracketed-pasted image path (quoted, as dragged) as a chip", async () => {
    makeShot();
    const { instance, props, type } = await renderInput();

    await type("see ");
    await type(paste(`'${shot}'`));
    expect(instance.lastFrame()).toContain("see [Image #1]");
    expect(instance.lastFrame()).not.toContain(dir);

    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("see", {
      images: [{ data: bytes.toString("base64"), mimeType: "image/png" }],
      displayText: "see [Image #1] ",
    });
  });

  it("attaches an image path delivered as one raw chunk without bracketed paste", async () => {
    makeShot();
    const { instance, type } = await renderInput();
    await type(shot.replace(/ /g, "\\ "));
    expect(instance.lastFrame()).toContain("[Image #1]");
  });

  it("keeps non-image paths as ordinary text", async () => {
    makeShot();
    const notes = path.join(dir, "notes.txt");
    fs.writeFileSync(notes, "hi");
    const { instance, props, type } = await renderInput();
    await type(paste(notes));
    expect(instance.lastFrame()).toContain("notes.txt");
    expect(instance.lastFrame()).not.toContain("[Image");
    expect(props.onAttachError).not.toHaveBeenCalled();
  });

  it("pastes the path as text and explains why when agy lacks image support", async () => {
    makeShot();
    const { instance, props, type } = await renderInput({ imagesSupported: false });
    await type(paste(shot));
    expect(props.onAttachError).toHaveBeenCalledWith("Images aren't supported by this agy version");
    expect(instance.lastFrame()).toContain("my shot.png");
    expect(instance.lastFrame()).not.toContain("[Image");
  });
});
