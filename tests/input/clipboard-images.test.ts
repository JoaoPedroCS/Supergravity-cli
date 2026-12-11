import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import {
  clearClipboardBackendCache,
  defaultWriteRunner,
  ClipboardError,
  ClipboardImageError,
  MAX_IMAGE_BYTES,
  ClipboardWriteError,
  readClipboardContent,
  readClipboardImage,
  readClipboardText,
  writeClipboardText,
  type CommandRunner,
  type WriteCommandRunner,
  IMAGES_UNSUPPORTED_MESSAGE,
} from "../../src/input/clipboard.js";
import {
  detectImageMimeType,
  imageFromPastedText,
  imageFromPastedTextAsync,
  parsePastedPath,
} from "../../src/input/image-path.js";
import { type TranscriptEntry } from "../../src/types/acp.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";

// ---- clipboard ----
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

afterEach(() => {
  clearClipboardBackendCache();
});

describe("readClipboardImage", () => {
  it("reports typed codes for missing tools and unsupported clipboard content", async () => {
    const missing = recordingRunner(() => enoent());
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: missing.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "no_tool" });

    const text = recordingRunner(() => Buffer.from("plain text"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: text.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "no_content" });

    const failed = recordingRunner(() => new Error("reader failed"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: failed.run, platform: "linux" }),
    ).rejects.toBeInstanceOf(ClipboardError);

    const ioFailed = recordingRunner(() =>
      Object.assign(new Error("reader failed"), { code: "EIO" }),
    );
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "io-failure" }, run: ioFailed.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "failed" });

    const killedTimeout = recordingRunner(() =>
      Object.assign(new Error("timed out"), { killed: true }),
    );
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "timeout-killed" }, run: killedTimeout.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "failed" });

    const sigtermTimeout = recordingRunner(() =>
      Object.assign(new Error("timed out"), { signal: "SIGTERM" }),
    );
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "timeout-sigterm" }, run: sigtermTimeout.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "failed" });
  });

  it("reuses the discovered clipboard backend for later reads in the same environment", async () => {
    const env = { WAYLAND_DISPLAY: "cached-wayland", DISPLAY: ":9" };
    const first = recordingRunner(() => PNG_BYTES);
    await readClipboardImage({ env, run: first.run, platform: "linux" });
    const second = recordingRunner((_cmd, args) =>
      args.includes("image/png") ? Buffer.from("no image") : Buffer.from("text"),
    );
    await readClipboardText({ env, run: second.run, platform: "linux" });
    expect(second.calls.map(([cmd]) => cmd)).toEqual(["wl-paste"]);
  });

  it("refuses clipboard images over 20 MB, including when the reader hits maxBuffer", async () => {
    const huge = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);
    const big = recordingRunner(() => huge);
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: big.run, platform: "linux" }),
    ).rejects.toThrow(/too large \(max 20 MB\)/);
    const overflow = recordingRunner(() =>
      Object.assign(new Error("maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
    );
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: overflow.run, platform: "linux" }),
    ).rejects.toMatchObject({ code: "too_large" });
  });

  it("reads a PNG with wl-paste on Wayland", async () => {
    const { run, calls } = recordingRunner(() => PNG_BYTES);
    const image = await readClipboardImage({ env: { WAYLAND_DISPLAY: "wayland-0" }, run, platform: "linux" });
    expect(calls).toEqual([["wl-paste", ["--no-newline", "--type", "image/png"]]]);
    expect(image).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
  });

  it("reads a PNG with xclip on X11", async () => {
    const { run, calls } = recordingRunner(() => PNG_BYTES);
    await readClipboardImage({ env: { DISPLAY: ":0" }, run, platform: "linux" });
    expect(calls).toEqual([["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]]);
  });

  it("falls back to xclip when wl-paste is not installed or fails", async () => {
    const { run, calls } = recordingRunner((cmd) => (cmd === "wl-paste" ? enoent() : PNG_BYTES));
    const image = await readClipboardImage({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" });
    expect(calls.map(([cmd]) => cmd)).toEqual(["wl-paste", "xclip"]);
    expect(image.mimeType).toBe("image/png");

    const nonEnoent = recordingRunner((cmd) =>
      cmd === "wl-paste" ? new Error("wl-paste failed") : PNG_BYTES,
    );
    const fallbackImg = await readClipboardImage({
      env: { WAYLAND_DISPLAY: "w-err", DISPLAY: ":0" },
      run: nonEnoent.run,
      platform: "linux",
    });
    expect(nonEnoent.calls.map(([cmd]) => cmd)).toEqual(["wl-paste", "xclip"]);
    expect(fallbackImg.mimeType).toBe("image/png");
  });

  it("preserves hard errors like maxBuffer and timeout when fallback does not succeed", async () => {
    const overflowThenMissing = recordingRunner((cmd) =>
      cmd === "wl-paste"
        ? Object.assign(new Error("maxBuffer"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })
        : enoent(),
    );
    await expect(
      readClipboardImage({
        env: { WAYLAND_DISPLAY: "w-overflow", DISPLAY: ":0" },
        run: overflowThenMissing.run,
        platform: "linux",
      }),
    ).rejects.toMatchObject({ code: "too_large" });

    const timeoutThenMissing = recordingRunner((cmd) =>
      cmd === "wl-paste"
        ? Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" })
        : enoent(),
    );
    await expect(
      readClipboardImage({
        env: { WAYLAND_DISPLAY: "w-timeout", DISPLAY: ":0" },
        run: timeoutThenMissing.run,
        platform: "linux",
      }),
    ).rejects.toMatchObject({ code: "failed" });
  });

  it.each([
    ["failed", { signal: "SIGTERM" }],
    ["too_large", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }],
  ])("preserves %s when the alternate backend has no content", async (code, props) => {
    const { run } = recordingRunner((cmd) =>
      cmd === "wl-paste"
        ? Object.assign(new Error("Read failed"), props)
        : new Error("No suitable type of content copied"),
    );
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" }),
    ).rejects.toMatchObject({ code });
  });

  it("reports a missing image when the tool runs but the clipboard holds no PNG", async () => {
    const failing = recordingRunner(() => new Error("No suitable type of content copied"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: failing.run, platform: "linux" }),
    ).rejects.toThrow("No image in the clipboard");

    const text = recordingRunner(() => Buffer.from("hello"));
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w" }, run: text.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);
  });

  it("explains how to get a clipboard tool when none is installed", async () => {
    const { run } = recordingRunner(() => enoent());
    await expect(
      readClipboardImage({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" }),
    ).rejects.toThrow("Install wl-clipboard (wl-paste) or xclip to paste images");
  });
});

describe("readClipboardText", () => {
  it("reads UTF-8 text with wl-paste --no-newline on Wayland", async () => {
    const { run, calls } = recordingRunner(() => Buffer.from("hello 世界", "utf8"));
    const text = await readClipboardText({ env: { WAYLAND_DISPLAY: "wayland-0" }, run, platform: "linux" });
    expect(calls).toEqual([["wl-paste", ["--no-newline"]]]);
    expect(text).toBe("hello 世界");
  });

  it("reads UTF-8 text with xclip on X11 and falls back from wl-paste on ENOENT", async () => {
    const x11 = recordingRunner(() => Buffer.from("from x11", "utf8"));
    expect(await readClipboardText({ env: { DISPLAY: ":0" }, run: x11.run, platform: "linux" })).toBe("from x11");
    expect(x11.calls).toEqual([["xclip", ["-selection", "clipboard", "-o"]]]);

    const fallback = recordingRunner((cmd) =>
      cmd === "wl-paste" ? enoent() : Buffer.from("fallback text", "utf8"),
    );
    expect(
      await readClipboardText({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run: fallback.run, platform: "linux" }),
    ).toBe("fallback text");
    expect(fallback.calls.map(([cmd]) => cmd)).toEqual(["wl-paste", "xclip"]);
  });

  it("throws ClipboardImageError when clipboard is empty or no tool is installed", async () => {
    const empty = recordingRunner(() => Buffer.alloc(0));
    await expect(
      readClipboardText({ env: { WAYLAND_DISPLAY: "w" }, run: empty.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);

    const failed = recordingRunner(() => new Error("Nothing is copied"));
    await expect(
      readClipboardText({ env: { WAYLAND_DISPLAY: "w" }, run: failed.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);

    const missing = recordingRunner(() => enoent());
    await expect(
      readClipboardText({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run: missing.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);
  });
});

describe("readClipboardContent", () => {
  it("returns { kind: 'image', image } when an image is on the clipboard", async () => {
    const { run, calls } = recordingRunner(() => PNG_BYTES);
    const content = await readClipboardContent({ env: { WAYLAND_DISPLAY: "w" }, run, platform: "linux" });
    expect(content).toEqual({
      kind: "image",
      image: { data: PNG_BYTES.toString("base64"), mimeType: "image/png" },
    });
    expect(calls).toEqual([["wl-paste", ["--no-newline", "--type", "image/png"]]]);
  });

  it("falls back to { kind: 'text', text } when image read fails and text is present", async () => {
    const { run, calls } = recordingRunner((_cmd, args) =>
      args.includes("image/png")
        ? new Error("No suitable type of content copied")
        : Buffer.from("pasted text", "utf8"),
    );
    const content = await readClipboardContent({ env: { WAYLAND_DISPLAY: "w" }, run, platform: "linux" });
    expect(content).toEqual({ kind: "text", text: "pasted text" });
    expect(calls).toEqual([
      ["wl-paste", ["--no-newline", "--type", "image/png"]],
      ["wl-paste", ["--no-newline"]],
    ]);
  });

  it("throws when both image and text fail or when image exceeds 20 MB", async () => {
    const empty = recordingRunner(() => new Error("Nothing is copied"));
    await expect(
      readClipboardContent({ env: { WAYLAND_DISPLAY: "w" }, run: empty.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);

    const missing = recordingRunner(() => enoent());
    await expect(
      readClipboardContent({ env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run: missing.run, platform: "linux" }),
    ).rejects.toThrow(ClipboardImageError);

    const huge = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);
    const big = recordingRunner(() => huge);
    await expect(
      readClipboardContent({ env: { WAYLAND_DISPLAY: "w" }, run: big.run, platform: "linux" }),
    ).rejects.toThrow(/too large \(max 20 MB\)/);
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
    await writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "wayland-0" }, run, platform: "linux" });
    expect(calls).toEqual([["wl-copy", [], "hi"]]);
  });

  it("writes text with xclip -selection clipboard when only DISPLAY is set", async () => {
    const { run, calls } = recordingWriteRunner(() => undefined);
    await writeClipboardText("hi", { env: { DISPLAY: ":0" }, run, platform: "linux" });
    expect(calls).toEqual([["xclip", ["-selection", "clipboard"], "hi"]]);
  });

  it("falls back to xclip when wl-copy fails with ENOENT", async () => {
    const { run, calls } = recordingWriteRunner((cmd) => (cmd === "wl-copy" ? enoent() : undefined));
    await writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" });
    expect(calls.map(([cmd]) => cmd)).toEqual(["wl-copy", "xclip"]);
  });

  it("throws ClipboardWriteError with install hint when both fail with ENOENT", async () => {
    const { run } = recordingWriteRunner(() => enoent());
    await expect(
      writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" }),
    ).rejects.toThrow(ClipboardWriteError);
    await expect(
      writeClipboardText("hi", { env: { WAYLAND_DISPLAY: "w", DISPLAY: ":0" }, run, platform: "linux" }),
    ).rejects.toThrow("Install wl-clipboard (wl-copy) or xclip to copy to clipboard");
  });

  it("falls back to OSC 52 (and tmux DCS passthrough) when native tools are unavailable", async () => {
    const { run } = recordingWriteRunner(() => enoent());
    const written: string[] = [];
    await writeClipboardText("hello ssh", {
      env: {},
      run,
      platform: "linux",
      writeStdout: (seq) => written.push(seq),
    });
    const b64 = Buffer.from("hello ssh", "utf8").toString("base64");
    expect(written).toEqual([`\x1b]52;c;${b64}\x07`]);

    const tmuxWritten: string[] = [];
    await writeClipboardText("hello tmux", {
      env: { TMUX: "/tmp/tmux-1000/default,123,0" },
      run,
      platform: "linux",
      writeStdout: (seq) => tmuxWritten.push(seq),
    });
    const tmuxB64 = Buffer.from("hello tmux", "utf8").toString("base64");
    // Raw for tmux's own set-clipboard, wrapped for allow-passthrough.
    expect(tmuxWritten).toEqual([
      `\x1b]52;c;${tmuxB64}\x07\x1bPtmux;\x1b\x1b]52;c;${tmuxB64}\x07\x1b\\`,
    ]);

    // Exceeding 100 KB cap refuses OSC 52 and throws ClipboardWriteError
    const huge = "x".repeat(101 * 1024);
    await expect(
      writeClipboardText(huge, {
        env: {},
        run,
        platform: "linux",
        writeStdout: () => {},
      }),
    ).rejects.toThrow(ClipboardWriteError);
  });
});

describe("macOS clipboard (darwin)", () => {
  it("reads and writes UTF-8 text with pbpaste and pbcopy", async () => {
    const read = recordingRunner(() => Buffer.from("mac text", "utf8"));
    expect(await readClipboardText({ run: read.run, platform: "darwin" })).toBe("mac text");
    expect(read.calls).toEqual([["pbpaste", []]]);

    const write = recordingWriteRunner(() => undefined);
    await writeClipboardText("copied", { run: write.run, platform: "darwin" });
    expect(write.calls).toEqual([["pbcopy", [], "copied"]]);
  });

  it("reads a PNG image with pngpaste first and falls back to osascript on ENOENT or failure", async () => {
    const primary = recordingRunner(() => PNG_BYTES);
    const img1 = await readClipboardImage({ run: primary.run, platform: "darwin" });
    expect(primary.calls).toEqual([["pngpaste", ["-"]]]);
    expect(img1).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    const fallback = recordingRunner((cmd) =>
      cmd === "pngpaste" ? enoent() : Buffer.from(`${PNG_BYTES.toString("base64")}\n`, "utf8"),
    );
    const img2 = await readClipboardImage({ run: fallback.run, platform: "darwin" });
    expect(fallback.calls.map(([cmd]) => cmd)).toEqual(["pngpaste", "osascript"]);
    expect(img2).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    const nonEnoentFallback = recordingRunner((cmd) =>
      cmd === "pngpaste"
        ? new Error("pngpaste failed")
        : Buffer.from(`${PNG_BYTES.toString("base64")}\n`, "utf8"),
    );
    const img3 = await readClipboardImage({ run: nonEnoentFallback.run, platform: "darwin" });
    expect(nonEnoentFallback.calls.map(([cmd]) => cmd)).toEqual(["pngpaste", "osascript"]);
    expect(img3).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });
  });

  it("enforces MAX_IMAGE_BYTES, rejects non-PNG, and uses macOS-specific no_tool messages", async () => {
    const huge = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);
    const big = recordingRunner(() => huge);
    await expect(readClipboardImage({ run: big.run, platform: "darwin" })).rejects.toMatchObject({
      code: "too_large",
    });

    const nonPng = recordingRunner((cmd) =>
      cmd === "pngpaste" ? enoent() : Buffer.from(Buffer.from("not png").toString("base64"), "utf8"),
    );
    await expect(readClipboardImage({ run: nonPng.run, platform: "darwin" })).rejects.toMatchObject({
      code: "no_content",
    });

    const missing = recordingRunner(() => enoent());
    await expect(readClipboardImage({ run: missing.run, platform: "darwin" })).rejects.toMatchObject({
      code: "no_tool",
    });
    await expect(readClipboardImage({ run: missing.run, platform: "darwin" })).rejects.not.toThrow(
      /wl-clipboard|xclip/,
    );
    await expect(readClipboardText({ run: missing.run, platform: "darwin" })).rejects.not.toThrow(
      /wl-clipboard|xclip/,
    );
    const missingWrite = recordingWriteRunner(() => enoent());
    await expect(
      writeClipboardText("x", { run: missingWrite.run, platform: "darwin" }),
    ).rejects.not.toThrow(/wl-clipboard|xclip/);
  });
});

describe("Windows clipboard (win32)", () => {
  it("reads and writes UTF-8 text with powershell.exe and falls back to pwsh on ENOENT", async () => {
    const read = recordingRunner(() => Buffer.from("win text\r\nline2", "utf8"));
    expect(await readClipboardText({ run: read.run, platform: "win32" })).toBe("win text\r\nline2");
    expect(read.calls[0]?.[0]).toBe("powershell.exe");

    const fallbackRead = recordingRunner((cmd) =>
      cmd === "powershell.exe" ? enoent() : Buffer.from("pwsh text", "utf8"),
    );
    expect(await readClipboardText({ run: fallbackRead.run, platform: "win32" })).toBe("pwsh text");
    expect(fallbackRead.calls.map(([cmd]) => cmd)).toEqual(["powershell.exe", "pwsh"]);

    const write = recordingWriteRunner((cmd) => (cmd === "powershell.exe" ? enoent() : undefined));
    await writeClipboardText("win copy", { run: write.run, platform: "win32" });
    expect(write.calls.map(([cmd]) => cmd)).toEqual(["powershell.exe", "pwsh"]);
    expect(write.calls[1]?.[2]).toBe("win copy");
    const psCommand = write.calls[0]?.[1]?.join(" ") ?? "";
    expect(psCommand).toContain("if ($t.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $t }");
  });

  it("reads PNG image via base64 stdout and enforces PNG signature and size", async () => {
    const valid = recordingRunner(() => Buffer.from(PNG_BYTES.toString("base64"), "utf8"));
    const img = await readClipboardImage({ run: valid.run, platform: "win32" });
    expect(valid.calls[0]?.[0]).toBe("powershell.exe");
    expect(img).toEqual({ data: PNG_BYTES.toString("base64"), mimeType: "image/png" });

    const empty = recordingRunner(() => Buffer.from("   ", "utf8"));
    await expect(readClipboardImage({ run: empty.run, platform: "win32" })).rejects.toMatchObject({
      code: "no_content",
    });

    const missing = recordingRunner(() => enoent());
    await expect(readClipboardImage({ run: missing.run, platform: "win32" })).rejects.toMatchObject({
      code: "no_tool",
    });
    await expect(readClipboardImage({ run: missing.run, platform: "win32" })).rejects.toThrow(
      /PowerShell/i,
    );
  });
});

describe("defaultWriteRunner (real child process)", () => {
  it("resolves when the command exits even if a background child keeps stdio open (xclip)", async () => {
    const started = Date.now();
    // Like xclip: exit immediately while a detached grandchild keeps running.
    await defaultWriteRunner(
      process.execPath,
      [
        "-e",
        "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { stdio: 'inherit', detached: true }).unref();",
      ],
      "copied",
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("rejects on a non-zero exit and survives EPIPE on a command that ignores stdin", async () => {
    await expect(
      defaultWriteRunner(process.execPath, ["-e", "process.exit(3)"], "x"),
    ).rejects.toThrow(/code 3/);
    await expect(
      defaultWriteRunner(process.execPath, ["-e", "process.exit(0)"], "y".repeat(1 << 20)),
    ).resolves.toBeUndefined();
  });
});

// ---- image-path ----
const PNG_FILE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([4, 0, 0, 0]),
  Buffer.from("WEBP"),
  Buffer.from([1, 2]),
]);

describe("pasted image paths", () => {
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-image-path-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("parsePastedPath", () => {
  const opts = { cwd: "/work", home: "/home/me", platform: "linux" as const };

  it("accepts absolute, home, relative and file:// paths, quoted or shell-escaped", () => {
    expect(parsePastedPath("/tmp/a.png", opts)).toBe("/tmp/a.png");
    expect(parsePastedPath("  /tmp/a.png\n", opts)).toBe("/tmp/a.png");
    expect(parsePastedPath("'/tmp/my shot.png'", opts)).toBe("/tmp/my shot.png");
    expect(parsePastedPath('"/tmp/my shot.png"', opts)).toBe("/tmp/my shot.png");
    expect(parsePastedPath("/tmp/my\\ shot\\ (2).png", opts)).toBe("/tmp/my shot (2).png");
    expect(parsePastedPath("file:///tmp/my%20shot.png", opts)).toBe("/tmp/my shot.png");
    expect(parsePastedPath("~/Pictures/a.png", opts)).toBe("/home/me/Pictures/a.png");
    expect(parsePastedPath("./shots/a.png", opts)).toBe("/work/shots/a.png");
  });

  it("parses Windows drive, UNC, relative, tilde, and file:// paths without corrupting backslashes", () => {
    const winOpts = { cwd: "C:\\work", home: "C:\\Users\\a", platform: "win32" as const };
    expect(parsePastedPath("C:\\Users\\a\\shot.png", winOpts)).toBe("C:\\Users\\a\\shot.png");
    expect(parsePastedPath('"C:\\Users\\my shot.png"', winOpts)).toBe("C:\\Users\\my shot.png");
    expect(parsePastedPath("\\\\server\\share\\shot.png", winOpts)).toBe("\\\\server\\share\\shot.png");
    expect(parsePastedPath(".\\shot.png", winOpts)).toBe("C:\\work\\shot.png");
    expect(parsePastedPath("~\\shot.png", winOpts)).toBe("C:\\Users\\a\\shot.png");
    expect(parsePastedPath("file:///C:/Users/a/shot.png", winOpts)).toBe("C:\\Users\\a\\shot.png");
  });

  it("recognizes quoted Windows drive and UNC paths on non-Windows platforms", () => {
    expect(parsePastedPath('"C:\\images\\shot.png"', opts)).toBe("C:\\images\\shot.png");
    expect(parsePastedPath("'C:\\images\\shot.png'", opts)).toBe("C:\\images\\shot.png");
    expect(parsePastedPath('"\\\\server\\share\\img.png"', opts)).toBe("\\\\server\\share\\img.png");
  });

  it("rejects ordinary text and multi-line pastes", () => {
    expect(parsePastedPath("fix the bug", opts)).toBeNull();
    expect(parsePastedPath("a.png", opts)).toBeNull();
    expect(parsePastedPath("/tmp/a.png\n/tmp/b.png", opts)).toBeNull();
    expect(parsePastedPath("", opts)).toBeNull();
  });
});

describe("imageFromPastedText", () => {
  it("loads .png, .jpg/.jpeg and .webp files with the right MIME type", () => {
    const cases: Array<[string, string, Buffer]> = [
      ["a.png", "image/png", PNG_FILE_BYTES],
      ["b.JPG", "image/jpeg", JPEG_BYTES],
      ["c.jpeg", "image/jpeg", JPEG_BYTES],
      ["d.webp", "image/webp", WEBP_BYTES],
    ];
    for (const [name, mimeType, bytes] of cases) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, bytes);
      expect(imageFromPastedText(file)).toEqual({ data: bytes.toString("base64"), mimeType });
    }
    const spaced = path.join(dir, "my shot.png");
    fs.writeFileSync(spaced, PNG_FILE_BYTES);
    expect(imageFromPastedText(pathToFileURL(spaced).href)?.mimeType).toBe("image/png");
  });

  it("loads pasted image paths asynchronously and returns null for non-image text", async () => {
    const file = path.join(dir, "async.png");
    fs.writeFileSync(file, PNG_FILE_BYTES);
    await expect(imageFromPastedTextAsync(file)).resolves.toEqual({
      data: PNG_FILE_BYTES.toString("base64"),
      mimeType: "image/png",
    });
    await expect(imageFromPastedTextAsync("not an image path")).resolves.toBeNull();
  });

  it("returns null for missing files, directories and other extensions", () => {
    fs.writeFileSync(path.join(dir, "notes.txt"), "hi");
    fs.mkdirSync(path.join(dir, "folder.png"));
    expect(imageFromPastedText(path.join(dir, "missing.png"))).toBeNull();
    expect(imageFromPastedText(path.join(dir, "notes.txt"))).toBeNull();
    expect(imageFromPastedText(path.join(dir, "folder.png"))).toBeNull();
    expect(imageFromPastedText("hello world")).toBeNull();
  });
});

describe("detectImageMimeType", () => {
  it("identifies PNG, JPEG and WebP by magic bytes", () => {
    expect(detectImageMimeType(PNG_FILE_BYTES)).toBe("image/png");
    expect(detectImageMimeType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageMimeType(WEBP_BYTES)).toBe("image/webp");
  });

  it("returns null for plain text and truncated headers", () => {
    expect(detectImageMimeType(Buffer.from("hello world, not an image"))).toBeNull();
    expect(detectImageMimeType(PNG_FILE_BYTES.subarray(0, 5))).toBeNull();
    expect(detectImageMimeType(JPEG_BYTES.subarray(0, 2))).toBeNull();
    expect(detectImageMimeType(WEBP_BYTES.subarray(0, 10))).toBeNull();
    expect(detectImageMimeType(new Uint8Array())).toBeNull();
  });
});

describe("imageFromPastedText magic bytes and unsupported agy", () => {
  it("does not read the file when images are unsupported", () => {
    const file = path.join(dir, "a.png");
    fs.writeFileSync(file, PNG_FILE_BYTES);
    const spy = vi.spyOn(fs, "readFileSync");
    try {
      expect(() => imageFromPastedText(file, { imagesSupported: false })).toThrow(
        new ClipboardImageError(IMAGES_UNSUPPORTED_MESSAGE),
      );
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("uses the detected MIME type instead of the extension", () => {
    const file = path.join(dir, "really-jpeg.png");
    fs.writeFileSync(file, JPEG_BYTES);
    expect(imageFromPastedText(file)?.mimeType).toBe("image/jpeg");
  });

  it("rejects non-image bytes masquerading as an image", () => {
    const file = path.join(dir, "fake.png");
    fs.writeFileSync(file, "just some text");
    expect(() => imageFromPastedText(file)).toThrow(ClipboardImageError);
    expect(() => imageFromPastedText(file)).toThrow(/invalid image/i);
  });
});

describe("20 MB image cap", () => {
  it("refuses a pasted image file over 20 MB without reading it", () => {
    const big = path.join(dir, "huge.png");
    fs.writeFileSync(big, PNG_FILE_BYTES);
    fs.truncateSync(big, MAX_IMAGE_BYTES + 1);
    expect(() => imageFromPastedText(big)).toThrow(/too large to attach \(max 20 MB\)/);
  });

  it("re-verifies buffer length after readFile to guard against TOCTOU growth", async () => {
    const file = path.join(dir, "toctou.png");
    fs.writeFileSync(file, PNG_FILE_BYTES);
    const oversized = Buffer.concat([PNG_FILE_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);

    const statSyncSpy = vi
      .spyOn(fs, "statSync")
      .mockReturnValueOnce({ isFile: () => true, size: PNG_FILE_BYTES.length } as fs.Stats);
    const readSyncSpy = vi.spyOn(fs, "readFileSync").mockReturnValueOnce(oversized);
    try {
      expect(() => imageFromPastedText(file)).toThrow(
        expect.objectContaining({ code: "too_large" }),
      );
    } finally {
      statSyncSpy.mockRestore();
      readSyncSpy.mockRestore();
    }

    const statAsyncSpy = vi
      .spyOn(fs.promises, "stat")
      .mockResolvedValueOnce({ isFile: () => true, size: PNG_FILE_BYTES.length } as fs.Stats);
    const readAsyncSpy = vi.spyOn(fs.promises, "readFile").mockResolvedValueOnce(oversized);
    try {
      await expect(imageFromPastedTextAsync(file)).rejects.toMatchObject({ code: "too_large" });
    } finally {
      statAsyncSpy.mockRestore();
      readAsyncSpy.mockRestore();
    }
  });
});
});

// ---- copy-targets ----
function entry(
  id: string,
  role: TranscriptEntry["role"],
  text: string,
): TranscriptEntry {
  return { id, role, text, toolCalls: [], blocks: [] };
}

describe("extractCopyTargets", () => {
  it("returns [] for an empty transcript or one without assistant text", () => {
    expect(extractCopyTargets([])).toEqual([]);
    expect(extractCopyTargets([entry("u1", "user", "hello"), entry("a1", "assistant", "   ")])).toEqual([]);
  });

  it("returns 1 target for a single plain assistant reply", () => {
    const targets = extractCopyTargets([
      entry("u1", "user", "hi"),
      entry("a1", "assistant", "Hello there!"),
    ]);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      kind: "response",
      label: "Last response",
      text: "Hello there!",
    });
  });

  it("extracts full response and fenced code blocks with stripped delimiters", () => {
    const markdown = [
      "Here are two snippets:",
      "```ts",
      "const a = 1;",
      "console.log(a);",
      "```",
      "And bash:",
      "```bash",
      "echo hi",
      "```",
    ].join("\n");

    const targets = extractCopyTargets([entry("a1", "assistant", markdown)]);
    expect(targets.map((t) => ({ kind: t.kind, label: t.label, text: t.text }))).toEqual([
      { kind: "response", label: "Last response", text: markdown },
      { kind: "code", label: "Code block #1 (ts)", text: "const a = 1;\nconsole.log(a);" },
      { kind: "code", label: "Code block #2 (bash)", text: "echo hi" },
    ]);
  });

  it("lists newest response, its code blocks, then previous replies up to maxRecentReplies", () => {
    const entries = [
      entry("a1", "assistant", "oldest"),
      entry("a2", "assistant", "second"),
      entry("a3", "assistant", "third"),
      entry("a4", "assistant", "newest\n```\nplain\n```"),
    ];
    const targets = extractCopyTargets(entries, 3);
    expect(targets.map((t) => [t.kind, t.label, t.text])).toEqual([
      ["response", "Last response", "newest\n```\nplain\n```"],
      ["code", "Code block #1", "plain"],
      ["response", "Previous reply #2", "third"],
      ["response", "Previous reply #3", "second"],
    ]);
  });

  it("ignores hidden keepalive assistant entries", () => {
    const entries: TranscriptEntry[] = [
      entry("u1", "user", "real prompt"),
      entry("a1", "assistant", "real answer"),
      { ...entry("u2", "user", "keepalive ping"), hidden: true },
      { ...entry("a2", "assistant", "OK"), hidden: true },
    ];
    const targets = extractCopyTargets(entries);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.text).toBe("real answer");
  });
});

describe("writeClipboardText under tmux", () => {
  const TMUX_ENV = { TMUX: "/tmp/tmux-1000/default,123,0" };

  it("copies through tmux load-buffer when the native tools are missing", async () => {
    const { run, calls } = recordingWriteRunner((cmd) => (cmd === "tmux" ? undefined : enoent()));
    const written: string[] = [];
    const unconfirmed = await writeClipboardText("over ssh", {
      env: TMUX_ENV,
      run,
      platform: "linux",
      writeStdout: (seq) => written.push(seq),
    });
    expect(calls.at(-1)).toEqual(["tmux", ["load-buffer", "-w", "-"], "over ssh"]);
    expect(unconfirmed).toBe(false);
    // Also sent through tmux passthrough, for setups where set-clipboard is off.
    expect(written.join("")).toContain(Buffer.from("over ssh").toString("base64"));
  });

  it("reports an OSC 52-only copy as unconfirmed", async () => {
    const { run } = recordingWriteRunner(() => enoent());
    const unconfirmed = await writeClipboardText("osc only", {
      env: TMUX_ENV,
      run,
      platform: "linux",
      writeStdout: () => {},
    });
    expect(unconfirmed).toBe(true);
  });
});
