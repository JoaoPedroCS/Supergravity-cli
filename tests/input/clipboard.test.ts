import { describe, expect, it } from "vitest";
import {
  defaultWriteRunner,
  ClipboardImageError,
  ClipboardWriteError,
  readClipboardImage,
  writeClipboardText,
  type CommandRunner,
  type WriteCommandRunner,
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

function recordingWriteRunner(
  impl: (cmd: string, args: readonly string[], input: string) => void | Error,
): { run: WriteCommandRunner; calls: Array<[string, readonly string[], string]> } {
  const calls: Array<[string, readonly string[], string]> = [];
  const run: WriteCommandRunner = async (cmd, args, input) => {
    calls.push([cmd, args, input]);
    const result = impl(cmd, args, input);
    if (result instanceof Error) {
      throw result;
    }
  };
  return { run, calls };
}

describe("writeClipboardText", () => {
  it("writes text with wl-copy when WAYLAND_DISPLAY is set", async () => {
    const { run, calls } = recordingWriteRunner(() => undefined);
    await writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "wayland-0" }, run });
    expect(calls).toEqual([["wl-copy", [], "hi"]]);
  });

  it("writes text with xclip -selection clipboard when only DISPLAY is set", async () => {
    const { run, calls } = recordingWriteRunner(() => undefined);
    await writeClipboardText("hi", { env: { DISPLAY: ":0" }, run });
    expect(calls).toEqual([["xclip", ["-selection", "clipboard"], "hi"]]);
  });

  it("falls back to xclip when wl-copy fails with ENOENT", async () => {
    const { run, calls } = recordingWriteRunner((cmd) => (cmd === "wl-copy" ? enoent() : undefined));
    await writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run });
    expect(calls.map(([cmd]) => cmd)).toEqual(["wl-copy", "xclip"]);
  });

  it("throws ClipboardWriteError with install hint when both fail with ENOENT", async () => {
    const { run } = recordingWriteRunner(() => enoent());
    await expect(
      writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run }),
    ).rejects.toThrow(ClipboardWriteError);
    await expect(
      writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run }),
    ).rejects.toThrow("Install wl-clipboard (wl-copy) or xclip to copy to clipboard");
  });
});

describe("defaultWriteRunner (real child process)", () => {
  it("resolves when the command exits even if a background child keeps stdio open (xclip)", async () => {
    const started = Date.now();
    // Like xclip: read stdin, then fork a long-lived child that inherits stdout/stderr.
    await defaultWriteRunner("sh", ["-c", "cat >/dev/null; sleep 3 &"], "copied");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("rejects on a non-zero exit and survives EPIPE on a command that ignores stdin", async () => {
    await expect(defaultWriteRunner("sh", ["-c", "exit 3"], "x")).rejects.toThrow(/code 3/);
    await expect(defaultWriteRunner("true", [], "y".repeat(1 << 20))).resolves.toBeUndefined();
  });
});
