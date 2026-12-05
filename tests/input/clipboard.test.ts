import { describe, expect, it } from "vitest";
import {
  ClipboardImageError,
  readClipboardImage,
  type CommandRunner,
} from "../../src/input/clipboard.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function enoent(): Error {
  return Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
}

function recordingRunner(
  impl: (cmd: string, args: readonly string[]) => Buffer | Error,
): { run: CommandRunner; calls: Array<[string, readonly string[]]> } {
  const calls: Array<[string, readonly string[]]> = [];
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, args]);
    const result = impl(cmd, args);
    if (result instanceof Error) {
      throw result;
    }
    return result;
  };
  return { run, calls };
}

describe("readClipboardImage", () => {
  it("reads a PNG with wl-paste on Wayland", async () => {
    const { run, calls } = recordingRunner(() => PNG_BYTES);
    const image = await readClipboardImage({ env: { WAYLAND_DISPLAY: "wayland-0" }, run });
    expect(calls).toEqual([["wl-paste", ["--no-newline", "--type", "image/png"]]]);
    expect(image).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
  });

  it("reads a PNG with xclip on X11", async () => {
    const { run, calls } = recordingRunner(() => PNG_BYTES);
    await readClipboardImage({ env: { DISPLAY: ":0" }, run });
    expect(calls).toEqual([["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]]);
  });

  it("falls back to xclip when wl-paste is not installed", async () => {
    const { run, calls } = recordingRunner((cmd) => (cmd === "wl-paste" ? enoent() : PNG_BYTES));
    const image = await readClipboardImage({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run });
    expect(calls.map(([cmd]) => cmd)).toEqual(["wl-paste", "xclip"]);
    expect(image.mimeType).toBe("image/png");
  });

  it("reports a missing image when the tool runs but the clipboard holds no PNG", async () => {
    const failing = recordingRunner(() => new Error("No suitable type of content copied"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: failing.run }),
    ).rejects.toThrow("No image in the clipboard");

    const text = recordingRunner(() => Buffer.from("hello"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: text.run }),
    ).rejects.toThrow(ClipboardImageError);
  });

  it("explains how to get a clipboard tool when none is installed", async () => {
    const { run } = recordingRunner(() => enoent());
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run }),
    ).rejects.toThrow("Install wl-clipboard (wl-paste) or xclip to paste images");
  });
});
