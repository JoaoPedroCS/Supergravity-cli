import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import {
  PromptInput,
  type PromptInputHandle,
  type PromptInputProps,
} from "../../src/ui/PromptInput.js";
import { ClipboardImageError, IMAGES_UNSUPPORTED_MESSAGE } from "../../src/input/clipboard.js";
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
      imagesFirst: true,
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
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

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

  it("does not read the file when agy lacks image support", async () => {
    makeShot();
    const spy = vi.spyOn(fs, "readFileSync");
    try {
      const { props, type } = await renderInput({ imagesSupported: false });
      await type(paste(shot));
      expect(props.onAttachError).toHaveBeenCalledWith(IMAGES_UNSUPPORTED_MESSAGE);
      expect(spy.mock.calls.filter(([f]) => f === shot)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("PromptInput clipboard races and empty paste", () => {
  function deferred() {
    let resolve!: (image: PromptImage) => void;
    const promise = new Promise<PromptImage>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }
  const flush = () => new Promise((r) => setTimeout(r, 100));

  it("drops a late clipboard read after the input was cleared", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const ref = React.createRef<PromptInputHandle>();
    const { instance, type } = await renderInput({ readClipboardImage, ref });
    await type("draft ");
    await type(CTRL_V);
    await act(async () => {
      ref.current?.clear();
    });
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("drops a late clipboard read when clear() is called on an empty input", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const ref = React.createRef<PromptInputHandle>();
    const { instance, type } = await renderInput({ readClipboardImage, ref });
    await type(CTRL_V);
    let cleared = true;
    await act(async () => {
      cleared = ref.current!.clear();
    });
    expect(cleared).toBe(false);
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("drops a late clipboard read after the prompt was submitted", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const { instance, type } = await renderInput({ readClipboardImage });
    await type("go");
    await type(CTRL_V);
    await type("\r");
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("drops a late clipboard read after unmount without error", async () => {
    let reject!: (error: Error) => void;
    const pending = new Promise<PromptImage>((_resolve, rej) => {
      reject = rej;
    });
    const readClipboardImage = vi.fn(() => pending);
    const { instance, type, props } = await renderInput({ readClipboardImage });
    await type(CTRL_V);
    await act(async () => {
      instance.unmount();
    });
    await act(async () => {
      reject(new ClipboardImageError("No image in the clipboard"));
      await flush();
    });
    expect(props.onAttachError).not.toHaveBeenCalled();
  });

  it("drops a late clipboard read after Enter ran a no-arg slash command", async () => {
    const d = deferred();
    const readClipboardImage = vi.fn(() => d.promise);
    const { instance, props, type } = await renderInput({
      readClipboardImage,
      availableCommands: [{ name: "usage", description: "usage" }],
    });
    await type("/usage");
    await type(CTRL_V);
    await type("\r");
    await act(async () => {
      d.resolve(PNG_A);
      await flush();
    });
    expect(props.onSubmit).toHaveBeenCalled();
    expect(instance.lastFrame()).not.toContain("[Image #1]");
  });

  it("attaches the clipboard image on an empty bracketed paste", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, type } = await renderInput({ readClipboardImage });
    await type("\u001b[200~\u001b[201~");
    await act(async () => {
      await flush();
    });
    expect(readClipboardImage).toHaveBeenCalledTimes(1);
    expect(instance.lastFrame()).toContain("[Image #1]");
  });

  it("reports unsupported images on an empty bracketed paste", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { props, type } = await renderInput({ readClipboardImage, imagesSupported: false });
    await type("\u001b[200~\u001b[201~");
    await act(async () => {
      await flush();
    });
    expect(readClipboardImage).not.toHaveBeenCalled();
    expect(props.onAttachError).toHaveBeenCalledWith(IMAGES_UNSUPPORTED_MESSAGE);
  });
});

describe("PromptInput Forward Delete (#9)", () => {
  const FWD_DELETE = "\u001b[3~";
  const LEFT = "\u001b[D";

  it("deletes the character at the cursor and is a no-op at the end", async () => {
    const { instance, props, type } = await renderInput();
    await type("abc");
    await type(FWD_DELETE);
    await type(LEFT);
    await type(LEFT);
    await type(FWD_DELETE); // deletes "b"
    await type("X"); // cursor stayed at index 1
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("aXc");
    expect(instance.lastFrame()).not.toContain("aXc");
  });

  it("removes a chip and its image only when the cursor sits on it", async () => {
    const readClipboardImage = vi.fn(async () => PNG_A);
    const { instance, props, type } = await renderInput({ readClipboardImage });
    await type(CTRL_V);
    await type("x");
    await type(LEFT); // before "x"
    await type(LEFT); // between the chip and its trailing space
    await type(FWD_DELETE); // removes the space (not the chip just before the cursor)
    expect(instance.lastFrame()).toContain("[Image #1]");
    await type(LEFT); // onto the chip
    await type(FWD_DELETE);
    expect(instance.lastFrame()).not.toContain("[Image");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("x");
  });
});

describe("PromptInput restore()", () => {
  it("restores text and image chips only into an empty input", async () => {
    const ref = React.createRef<PromptInputHandle>();
    const { instance, props, type } = await renderInput({
      ref,
    } as Partial<PromptInputProps>);
    let restored = false;
    await act(async () => {
      restored = ref.current!.restore({ text: "look [Image #1] now", images: [PNG_A] });
    });
    expect(restored).toBe(true);
    expect(instance.lastFrame() ?? "").toContain("look [Image #1] now");
    await type("\r");
    expect(props.onSubmit).toHaveBeenCalledWith("look now", {
      images: [PNG_A],
      displayText: "look [Image #1] now",
    });

    await type("typed");
    await act(async () => {
      restored = ref.current!.restore({ text: "old" });
    });
    expect(restored).toBe(false);
    expect(instance.lastFrame() ?? "").toContain("typed");
    expect(instance.lastFrame() ?? "").not.toContain("old");
  });
});
