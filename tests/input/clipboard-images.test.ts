import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import {
  clearClipboardBackendCache,
  defaultWriteRunner,
  ClipboardError,
  MAX_IMAGE_BYTES,
  ClipboardWriteError,
  readClipboardContent,
  readClipboardImage,
  readClipboardText,
  writeClipboardText,
  type ClipboardErrorCode,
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
import { type PromptImage, type TranscriptEntry } from "../../src/types/acp.js";
import { extractCopyTargets } from "../../src/ui/copy-targets.js";
import { isPosix } from "../helpers/env.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PNG_B64 = PNG_BYTES.toString("base64");
const PNG_IMAGE: PromptImage = { data: PNG_B64, mimeType: "image/png" };
const HUGE_PNG = Buffer.concat([PNG_BYTES, Buffer.alloc(MAX_IMAGE_BYTES)]);

const WL = { WAYLAND_DISPLAY: "wayland-0" };
const X11 = { DISPLAY: ":0" };
const BOTH = { ...WL, ...X11 };
const NONE = {};

const WLI = "wl-paste --no-newline --type image/png";
const XI = "xclip -selection clipboard -t image/png -o";
const WLT = "wl-paste --no-newline";
const XT = "xclip -selection clipboard -o";
const XST = "xsel --clipboard --output";
const WLC = "wl-copy";
const XC = "xclip -selection clipboard";
const XSW = "xsel --clipboard --input";
const PNGP = "pngpaste -";
const OSA = "osascript";
const PS = "powershell.exe";
const PWSH = "pwsh";

const fail = (props: object, message = "reader failed"): Error => Object.assign(new Error(message), props);
const NO_CONTENT = new Error("No suitable type of content copied");
const MAXBUF = fail({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
const EXIT3 = new Error("Command 'xclip' exited with code 3");
const OK = Buffer.alloc(0);

type Outcome = Buffer | string | Error;

function outcomeFor(outcomes: Record<string, Outcome>, cmd: string): Buffer {
  const outcome = outcomes[cmd] ?? fail({ code: "ENOENT" }, `spawn ${cmd} ENOENT`);
  if (outcome instanceof Error) throw outcome;
  return typeof outcome === "string" ? Buffer.from(outcome, "utf8") : outcome;
}

function callLabel(cmd: string, args: readonly string[]): string {
  return args.includes("-Command") || args.includes("-e") ? cmd : [cmd, ...args].join(" ");
}

function fakeRunners(outcomes: Record<string, Outcome>) {
  const calls: string[] = [];
  const inputs: string[] = [];
  const run: CommandRunner = async (cmd, args) => {
    calls.push(callLabel(cmd, args));
    return outcomeFor(outcomes, cmd);
  };
  const write: WriteCommandRunner = async (cmd, args, input) => {
    calls.push(callLabel(cmd, args));
    outcomeFor(outcomes, cmd);
    inputs.push(input);
  };
  return { run, write, calls, inputs };
}

async function settle(promise: Promise<unknown>): Promise<{ value?: unknown; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

const TOOL_NAMES: Partial<Record<NodeJS.Platform, RegExp>> = {
  linux: /wl-(paste|copy)|xclip/,
  darwin: /pngpaste|osascript|pbpaste|pbcopy/,
  win32: /powershell|pwsh/i,
};

function setStdoutTty(value: boolean): () => void {
  const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value, configurable: true, writable: true });
  return () => {
    if (original) Object.defineProperty(process.stdout, "isTTY", original);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  };
}

let restoreTty: () => void = () => {};
beforeEach(() => {
  restoreTty = setStdoutTty(false);
});
afterEach(() => {
  restoreTty();
  clearClipboardBackendCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

type MatrixRow = {
  name: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  kind: "image" | "text" | "write";
  run: Record<string, Outcome>;
  calls: string[];
  value?: unknown;
  code?: ClipboardErrorCode;
};

describe("per-platform clipboard matrix", () => {
  const rows: MatrixRow[] = [
    {
      name: "wl-paste on Wayland",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": PNG_BYTES },
      calls: [WLI],
      value: PNG_IMAGE,
    },
    {
      name: "xclip on X11",
      platform: "linux",
      env: X11,
      kind: "image",
      run: { xclip: PNG_BYTES },
      calls: [XI],
      value: PNG_IMAGE,
    },
    {
      name: "missing wl-paste falls back to xclip",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { xclip: PNG_BYTES },
      calls: [WLI, XI],
      value: PNG_IMAGE,
    },
    {
      name: "failing wl-paste falls back to xclip",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": NO_CONTENT, xclip: PNG_BYTES },
      calls: [WLI, XI],
      value: PNG_IMAGE,
    },
    {
      name: "no display tries both tools, then no_tool",
      platform: "linux",
      env: NONE,
      kind: "image",
      run: {},
      calls: [WLI, XI],
      code: "no_tool",
    },
    {
      name: "non-PNG bytes",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": "plain text" },
      calls: [WLI],
      code: "no_content",
    },
    {
      name: "tool runs but holds no PNG",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": NO_CONTENT },
      calls: [WLI],
      code: "no_content",
    },
    {
      name: "EIO",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": fail({ code: "EIO" }) },
      calls: [WLI],
      code: "failed",
    },
    {
      name: "EACCES",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": fail({ code: "EACCES" }) },
      calls: [WLI],
      code: "failed",
    },
    {
      name: "killed by timeout",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": fail({ killed: true }) },
      calls: [WLI],
      code: "failed",
    },
    {
      name: "SIGTERM",
      platform: "linux",
      env: WL,
      kind: "image",
      run: { "wl-paste": fail({ signal: "SIGTERM" }) },
      calls: [WLI],
      code: "failed",
    },
    {
      name: "maxBuffer, then missing xclip",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": MAXBUF },
      calls: [WLI, XI],
      code: "too_large",
    },
    {
      name: "timeout beats a later no_content",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": fail({ signal: "SIGTERM" }), xclip: NO_CONTENT },
      calls: [WLI, XI],
      code: "failed",
    },
    {
      name: "maxBuffer beats a later no_content",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": MAXBUF, xclip: NO_CONTENT },
      calls: [WLI, XI],
      code: "too_large",
    },
    {
      name: "a later hard error beats no_content",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": NO_CONTENT, xclip: fail({ code: "EIO" }) },
      calls: [WLI, XI],
      code: "failed",
    },
    {
      name: "too_large stays over a later hard error",
      platform: "linux",
      env: BOTH,
      kind: "image",
      run: { "wl-paste": MAXBUF, xclip: fail({ code: "EIO" }) },
      calls: [WLI, XI],
      code: "too_large",
    },
    {
      name: "pngpaste",
      platform: "darwin",
      env: NONE,
      kind: "image",
      run: { pngpaste: PNG_BYTES },
      calls: [PNGP],
      value: PNG_IMAGE,
    },
    {
      name: "missing pngpaste falls back to osascript",
      platform: "darwin",
      env: NONE,
      kind: "image",
      run: { osascript: `${PNG_B64}\n` },
      calls: [PNGP, OSA],
      value: PNG_IMAGE,
    },
    {
      name: "failing pngpaste falls back to osascript",
      platform: "darwin",
      env: NONE,
      kind: "image",
      run: { pngpaste: NO_CONTENT, osascript: `${PNG_B64}\n` },
      calls: [PNGP, OSA],
      value: PNG_IMAGE,
    },
    {
      name: "osascript returns non-PNG",
      platform: "darwin",
      env: NONE,
      kind: "image",
      run: { osascript: Buffer.from("not png").toString("base64") },
      calls: [PNGP, OSA],
      code: "no_content",
    },
    {
      name: "no macOS tool",
      platform: "darwin",
      env: NONE,
      kind: "image",
      run: {},
      calls: [PNGP, OSA],
      code: "no_tool",
    },
    {
      name: "powershell.exe",
      platform: "win32",
      env: NONE,
      kind: "image",
      run: { [PS]: PNG_B64 },
      calls: [PS],
      value: PNG_IMAGE,
    },
    {
      name: "missing powershell.exe falls back to pwsh",
      platform: "win32",
      env: NONE,
      kind: "image",
      run: { pwsh: PNG_B64 },
      calls: [PS, PWSH],
      value: PNG_IMAGE,
    },
    {
      name: "blank base64",
      platform: "win32",
      env: NONE,
      kind: "image",
      run: { [PS]: "   " },
      calls: [PS],
      code: "no_content",
    },
    { name: "no PowerShell", platform: "win32", env: NONE, kind: "image", run: {}, calls: [PS, PWSH], code: "no_tool" },
    {
      name: "wl-paste --no-newline keeps UTF-8",
      platform: "linux",
      env: WL,
      kind: "text",
      run: { "wl-paste": "hello 世界" },
      calls: [WLT],
      value: "hello 世界",
    },
    {
      name: "xclip on X11",
      platform: "linux",
      env: X11,
      kind: "text",
      run: { xclip: "from x11" },
      calls: [XT],
      value: "from x11",
    },
    {
      name: "missing wl-paste falls back to xclip",
      platform: "linux",
      env: BOTH,
      kind: "text",
      run: { xclip: "fallback text" },
      calls: [WLT, XT],
      value: "fallback text",
    },
    {
      name: "missing xclip falls back to xsel on X11",
      platform: "linux",
      env: X11,
      kind: "text",
      run: { xsel: "from xsel" },
      calls: [XT, XST],
      value: "from xsel",
    },
    {
      name: "missing wl-paste and xclip falls back to xsel",
      platform: "linux",
      env: BOTH,
      kind: "text",
      run: { xsel: "fallback xsel" },
      calls: [WLT, XT, XST],
      value: "fallback xsel",
    },
    {
      name: "empty clipboard",
      platform: "linux",
      env: WL,
      kind: "text",
      run: { "wl-paste": "" },
      calls: [WLT],
      code: "no_content",
    },
    {
      name: "tool error",
      platform: "linux",
      env: WL,
      kind: "text",
      run: { "wl-paste": new Error("Nothing is copied") },
      calls: [WLT],
      code: "no_content",
    },
    {
      name: "no Linux tool",
      platform: "linux",
      env: BOTH,
      kind: "text",
      run: {},
      calls: [WLT, XT, XST],
      code: "no_tool",
    },
    {
      name: "pbpaste",
      platform: "darwin",
      env: NONE,
      kind: "text",
      run: { pbpaste: "mac text" },
      calls: ["pbpaste"],
      value: "mac text",
    },
    { name: "no pbpaste", platform: "darwin", env: NONE, kind: "text", run: {}, calls: ["pbpaste"], code: "no_tool" },
    {
      name: "powershell.exe keeps CRLF",
      platform: "win32",
      env: NONE,
      kind: "text",
      run: { [PS]: "win text\r\nline2" },
      calls: [PS],
      value: "win text\r\nline2",
    },
    {
      name: "missing powershell.exe falls back to pwsh",
      platform: "win32",
      env: NONE,
      kind: "text",
      run: { pwsh: "pwsh text" },
      calls: [PS, PWSH],
      value: "pwsh text",
    },
    {
      name: "wl-copy on Wayland",
      platform: "linux",
      env: WL,
      kind: "write",
      run: { "wl-copy": OK },
      calls: [WLC],
      value: "hi",
    },
    {
      name: "xclip -selection clipboard on X11",
      platform: "linux",
      env: X11,
      kind: "write",
      run: { xclip: OK },
      calls: [XC],
      value: "hi",
    },
    {
      name: "missing wl-copy falls back to xclip",
      platform: "linux",
      env: BOTH,
      kind: "write",
      run: { xclip: OK },
      calls: [WLC, XC],
      value: "hi",
    },
    {
      name: "missing xclip falls back to xsel on X11",
      platform: "linux",
      env: X11,
      kind: "write",
      run: { xsel: OK },
      calls: [XC, XSW],
      value: "hi",
    },
    {
      name: "missing wl-copy and xclip falls back to xsel",
      platform: "linux",
      env: BOTH,
      kind: "write",
      run: { xsel: OK },
      calls: [WLC, XC, XSW],
      value: "hi",
    },
    {
      name: "no Linux tool",
      platform: "linux",
      env: BOTH,
      kind: "write",
      run: {},
      calls: [WLC, XC, XSW],
      code: "no_tool",
    },
    {
      name: "a failing tool surfaces its error",
      platform: "linux",
      env: X11,
      kind: "write",
      run: { xclip: EXIT3 },
      calls: [XC, XSW],
      code: "failed",
    },
    {
      name: "pbcopy",
      platform: "darwin",
      env: NONE,
      kind: "write",
      run: { pbcopy: OK },
      calls: ["pbcopy"],
      value: "hi",
    },
    { name: "no pbcopy", platform: "darwin", env: NONE, kind: "write", run: {}, calls: ["pbcopy"], code: "no_tool" },
    {
      name: "missing powershell.exe falls back to pwsh",
      platform: "win32",
      env: NONE,
      kind: "write",
      run: { pwsh: OK },
      calls: [PS, PWSH],
      value: "hi",
    },
    { name: "no PowerShell", platform: "win32", env: NONE, kind: "write", run: {}, calls: [PS, PWSH], code: "no_tool" },
  ];

  it.each(rows)("$platform $kind: $name", async ({ platform, env, kind, run: outcomes, calls, value, code }) => {
    const fake = fakeRunners(outcomes);
    const result = await settle(
      kind === "image"
        ? readClipboardImage({ env, run: fake.run, platform })
        : kind === "text"
          ? readClipboardText({ env, run: fake.run, platform })
          : writeClipboardText("hi", { env, run: fake.write, platform }),
    );

    expect(fake.calls).toEqual(calls);
    if (code === undefined) {
      expect(result).toEqual({ value: kind === "write" ? false : value });
      if (kind === "write") expect(fake.inputs).toEqual([value]);
      return;
    }
    const error = result.error as Error;
    if (kind === "write") {
      expect(error).toBeInstanceOf(ClipboardWriteError);
      if (code === "failed") expect(error.message).toContain(EXIT3.message);
    } else {
      expect(error).toBeInstanceOf(ClipboardError);
      expect(error).toMatchObject({ code });
    }
    if (code === "no_tool") {
      for (const [toolPlatform, names] of Object.entries(TOOL_NAMES)) {
        if (toolPlatform === platform) expect(error.message).toMatch(names!);
        else expect(error.message).not.toMatch(names!);
      }
      if (platform === "linux") {
        if (kind === "image") expect(error.message).not.toContain("xsel");
        else expect(error.message).toContain("xsel");
      }
    }
  });
});

describe("clipboard reads", () => {
  it("reuses the discovered clipboard backend for later reads in the same environment", async () => {
    const env = { WAYLAND_DISPLAY: "cached-wayland", DISPLAY: ":9" };
    await readClipboardImage({ env, run: fakeRunners({ "wl-paste": PNG_BYTES }).run, platform: "linux" });
    const second = fakeRunners({ "wl-paste": "text", xclip: "text" });
    await readClipboardText({ env, run: second.run, platform: "linux" });
    expect(second.calls).toEqual([WLT]);

    const x11Env = { WAYLAND_DISPLAY: "broken-wayland", DISPLAY: ":9" };
    await readClipboardImage({ env: x11Env, run: fakeRunners({ xclip: PNG_BYTES }).run, platform: "linux" });
    const third = fakeRunners({ "wl-paste": "text", xclip: "text" });
    await readClipboardText({ env: x11Env, run: third.run, platform: "linux" });
    expect(third.calls).toEqual([XT]);

    const xselEnv = { WAYLAND_DISPLAY: "xsel-wayland", DISPLAY: ":10" };
    const xselText = fakeRunners({ xsel: "hello via xsel" });
    await expect(readClipboardText({ env: xselEnv, run: xselText.run, platform: "linux" })).resolves.toBe(
      "hello via xsel",
    );
    expect(xselText.calls).toEqual([WLT, XT, XST]);

    const followUpImage = fakeRunners({ xsel: PNG_BYTES });
    await expect(readClipboardImage({ env: xselEnv, run: followUpImage.run, platform: "linux" })).rejects.toMatchObject(
      { code: "no_tool" },
    );
    expect(followUpImage.calls).toEqual([XI, WLI]);
  });

  it.each<{ name: string; platform: NodeJS.Platform; env: NodeJS.ProcessEnv; run: Record<string, Outcome> }>([
    { name: "linux image bytes over the cap", platform: "linux", env: WL, run: { "wl-paste": HUGE_PNG } },
    { name: "linux reader hitting maxBuffer", platform: "linux", env: WL, run: { "wl-paste": MAXBUF } },
    { name: "macOS pngpaste bytes over the cap", platform: "darwin", env: NONE, run: { pngpaste: HUGE_PNG } },
    { name: "Windows base64 over the cap", platform: "win32", env: NONE, run: { [PS]: HUGE_PNG.toString("base64") } },
  ])("refuses clipboard images over 20 MB: $name", async ({ platform, env, run }) => {
    await expect(readClipboardImage({ env, run: fakeRunners(run).run, platform })).rejects.toMatchObject({
      code: "too_large",
    });
  });

  it.each([
    {
      name: "image on the clipboard",
      image: PNG_BYTES,
      text: "unused",
      calls: [WLI],
      expected: { value: { kind: "image", image: PNG_IMAGE } },
    },
    {
      name: "no image, text present",
      image: NO_CONTENT,
      text: "pasted text",
      calls: [WLI, WLT],
      expected: { value: { kind: "text", text: "pasted text" } },
    },
    {
      name: "neither image nor text",
      image: NO_CONTENT,
      text: new Error("Nothing is copied"),
      calls: [WLI, WLT],
      expected: { error: expect.objectContaining({ code: "no_content" }) },
    },
    {
      name: "no tool at all",
      image: fail({ code: "ENOENT" }),
      text: fail({ code: "ENOENT" }),
      calls: [WLI, WLT],
      expected: { error: expect.objectContaining({ code: "no_tool" }) },
    },
    {
      name: "image over 20 MB, text never read",
      image: HUGE_PNG,
      text: "unused",
      calls: [WLI],
      expected: { error: expect.objectContaining({ code: "too_large" }) },
    },
  ])("readClipboardContent prefers an image, then text: $name", async ({ image, text, calls, expected }) => {
    const seen: string[] = [];
    const run: CommandRunner = async (cmd, args) => {
      seen.push(callLabel(cmd, args));
      return outcomeFor({ [cmd]: args.includes("image/png") ? image : text }, cmd);
    };
    expect(await settle(readClipboardContent({ env: WL, run, platform: "linux" }))).toEqual(expected);
    expect(seen).toEqual(calls);
  });

  it.each<{
    name: string;
    outcomes: Record<string, Outcome>;
    calls: string[];
    expected: { value?: unknown; error?: unknown };
  }>([
    {
      name: "image on clipboard in one powershell.exe invocation",
      outcomes: { [PS]: `IMAGE\n${PNG_B64}` },
      calls: [PS],
      expected: { value: { kind: "image", image: PNG_IMAGE } },
    },
    {
      name: "multiline UTF-8 text in one powershell.exe invocation",
      outcomes: { [PS]: "TEXT\nhello 世界\r\nsecond line\n" },
      calls: [PS],
      expected: { value: { kind: "text", text: "hello 世界\r\nsecond line\n" } },
    },
    {
      name: "missing powershell.exe falls back to one pwsh invocation",
      outcomes: { [PWSH]: "TEXT\npwsh line 1\r\nline 2" },
      calls: [PS, PWSH],
      expected: { value: { kind: "text", text: "pwsh line 1\r\nline 2" } },
    },
    {
      name: "empty clipboard tag stops after one invocation",
      outcomes: { [PS]: "EMPTY\n", [PWSH]: "TEXT\nshould-not-run" },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "no_content" }) },
    },
    {
      name: "blank stdout treated as empty clipboard after one invocation",
      outcomes: { [PS]: "", [PWSH]: "TEXT\nshould-not-run" },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "no_content" }) },
    },
    {
      name: "malformed tag fails without invoking pwsh",
      outcomes: { [PS]: "UNKNOWN\nhello", [PWSH]: "TEXT\nshould-not-run" },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "failed" }) },
    },
    {
      name: "non-PNG image payload fails without invoking pwsh",
      outcomes: { [PS]: `IMAGE\n${Buffer.from("not a png").toString("base64")}` },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "failed" }) },
    },
    {
      name: "decoded image over 20 MiB fails with too_large in one invocation",
      outcomes: { [PS]: `IMAGE\n${HUGE_PNG.toString("base64")}` },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "too_large" }) },
    },
    {
      name: "maxBuffer error fails with too_large in one invocation",
      outcomes: { [PS]: MAXBUF, [PWSH]: "TEXT\nshould-not-run" },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "too_large" }) },
    },
    {
      name: "timeout fails in one invocation without falling back to pwsh",
      outcomes: { [PS]: fail({ killed: true }), [PWSH]: "TEXT\nshould-not-run" },
      calls: [PS],
      expected: { error: expect.objectContaining({ code: "failed" }) },
    },
    {
      name: "no PowerShell executable reports no_tool",
      outcomes: {},
      calls: [PS, PWSH],
      expected: { error: expect.objectContaining({ code: "no_tool" }) },
    },
  ])("Windows readClipboardContent single tagged probe: $name", async ({ outcomes, calls, expected }) => {
    const fake = fakeRunners(outcomes);
    expect(await settle(readClipboardContent({ env: NONE, run: fake.run, platform: "win32" }))).toEqual(expected);
    expect(fake.calls).toEqual(calls);
  });
});

describe("clipboard writes", () => {
  it("falls back to OSC 52 (and tmux DCS passthrough) when native tools are unavailable", async () => {
    const { write } = fakeRunners({});
    const written: string[] = [];
    await writeClipboardText("hello ssh", {
      env: {},
      run: write,
      platform: "linux",
      writeStdout: (seq) => written.push(seq),
    });
    expect(written).toEqual([`\x1b]52;c;${Buffer.from("hello ssh").toString("base64")}\x07`]);

    const tmuxWritten: string[] = [];
    await writeClipboardText("hello tmux", {
      env: { TMUX: "/tmp/tmux-1000/default,123,0" },
      run: write,
      platform: "linux",
      writeStdout: (seq) => tmuxWritten.push(seq),
    });
    const tmuxB64 = Buffer.from("hello tmux").toString("base64");
    expect(tmuxWritten).toEqual([`\x1b]52;c;${tmuxB64}\x07\x1bPtmux;\x1b\x1b]52;c;${tmuxB64}\x07\x1b\\`]);

    await expect(
      writeClipboardText("x".repeat(101 * 1024), { env: {}, run: write, platform: "linux", writeStdout: () => {} }),
    ).rejects.toThrow(ClipboardWriteError);

    restoreTty();
    restoreTty = setStdoutTty(true);
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await writeClipboardText("tty", { env: {}, run: write, platform: "linux" });
    expect(stdoutWrite).toHaveBeenCalledWith(`\x1b]52;c;${Buffer.from("tty").toString("base64")}\x07`);
  });
});

describe("defaultWriteRunner (real child process)", () => {
  it("resolves when the command exits even if a background child keeps stdio open (xclip)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-write-runner-"));
    const pidFile = path.join(dir, "grandchild.pid");
    const script = [
      "const cp = require('node:child_process');",
      "const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: true });",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      "child.unref();",
    ].join(" ");
    let pid = 0;
    try {
      await defaultWriteRunner(process.execPath, ["-e", script], "copied");
      pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      if (pid > 0) {
        try {
          process.kill(pid);
        } catch {}
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects on a non-zero exit and survives EPIPE on a command that ignores stdin", async () => {
    await expect(defaultWriteRunner(process.execPath, ["-e", "process.exit(3)"], "x")).rejects.toThrow(/code 3/);
    await expect(
      defaultWriteRunner(process.execPath, ["-e", "process.exit(0)"], "y".repeat(1 << 20)),
    ).resolves.toBeUndefined();
  });
});

describe.runIf(isPosix)("real runners with fake clipboard binaries on PATH", () => {
  let bin: string;
  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-fakebin-"));
    vi.stubEnv("PATH", bin);
  });
  afterEach(() => {
    fs.rmSync(bin, { recursive: true, force: true });
  });

  function fake(name: string, body: string): void {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
  }
  const read = (file: string): string => fs.readFileSync(path.join(bin, file), "utf8");

  it("reads, writes and falls back through xclip, wl-copy, osascript and PowerShell fakes", async () => {
    await expect(readClipboardImage({ env: X11, platform: "linux" })).rejects.toMatchObject({ code: "no_tool" });

    fs.writeFileSync(path.join(bin, "img.png"), PNG_BYTES);
    fake(
      "xclip",
      `echo "$@" > "${bin}/xclip.args"\ncase "$*" in *image/png*) /bin/cat "${bin}/img.png" ;; *) printf 'héllo' ;; esac`,
    );
    await expect(readClipboardImage({ env: X11, platform: "linux" })).resolves.toEqual(PNG_IMAGE);
    expect(read("xclip.args").trim()).toBe("-selection clipboard -t image/png -o");
    await expect(readClipboardText({ env: BOTH, platform: "linux" })).resolves.toBe("héllo");

    fake("wl-copy", `/bin/cat > "${bin}/copied"`);
    await writeClipboardText("copy ✓", { env: WL, platform: "linux" });
    expect(read("copied")).toBe("copy ✓");

    fake("xclip", "echo 'Error: target image/png not available' >&2\nexit 3");
    await expect(readClipboardImage({ env: { DISPLAY: ":1" }, platform: "linux" })).rejects.toMatchObject({
      code: "no_content",
    });
    await expect(writeClipboardText("x", { env: { DISPLAY: ":1" }, platform: "linux" })).rejects.toThrow(/code 3/);

    fs.rmSync(path.join(bin, "xclip"));
    fake(
      "xsel",
      `echo "$@" > "${bin}/xsel.args"\ncase "$*" in *--input*) /bin/cat > "${bin}/xsel.copied" ;; *) printf 'from-xsel' ;; esac`,
    );
    await expect(readClipboardText({ env: { DISPLAY: ":2" }, platform: "linux" })).resolves.toBe("from-xsel");
    expect(read("xsel.args").trim()).toBe("--clipboard --output");
    await writeClipboardText("xsel ✓", { env: { DISPLAY: ":2" }, platform: "linux" });
    expect(read("xsel.copied")).toBe("xsel ✓");
    expect(read("xsel.args").trim()).toBe("--clipboard --input");
    await expect(readClipboardImage({ env: { DISPLAY: ":2" }, platform: "linux" })).rejects.toMatchObject({
      code: "no_tool",
    });

    fake("pngpaste", "exit 1");
    fake("osascript", `printf '%s' '${PNG_B64}'`);
    await expect(readClipboardImage({ env: NONE, platform: "darwin" })).resolves.toEqual(PNG_IMAGE);

    fake("pwsh", `/bin/cat > "${bin}/copied"`);
    await writeClipboardText("win ✓", { env: NONE, platform: "win32" });
    expect(read("copied")).toBe("win ✓");
    fake("powershell.exe", `printf '%s' '${PNG_B64}'`);
    await expect(readClipboardImage({ env: NONE, platform: "win32" })).resolves.toEqual(PNG_IMAGE);
  });
});

const PNG_FILE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([4, 0, 0, 0]),
  Buffer.from("WEBP"),
  Buffer.from([1, 2]),
]);

describe("parsePastedPath", () => {
  const posix = { cwd: "/work", home: "/home/me", platform: "linux" as const };
  const win = { cwd: "C:\\work\\sub", home: "C:\\Users\\a", platform: "win32" as const };

  it.each([
    ["/tmp/a.png", posix, "/tmp/a.png"],
    ["  /tmp/a.png\n", posix, "/tmp/a.png"],
    ["'/tmp/my shot.png'", posix, "/tmp/my shot.png"],
    ['"/tmp/my shot.png"', posix, "/tmp/my shot.png"],
    ["/tmp/my\\ shot\\ (2).png", posix, "/tmp/my shot (2).png"],
    ["file:///tmp/my%20shot.png", posix, "/tmp/my shot.png"],
    ["~/Pictures/a.png", posix, "/home/me/Pictures/a.png"],
    ["./shots/a.png", posix, "/work/shots/a.png"],
    ["../a.png", posix, "/a.png"],
    ['"C:\\images\\shot.png"', posix, "C:\\images\\shot.png"],
    ["'C:\\images\\shot.png'", posix, "C:\\images\\shot.png"],
    ['"\\\\server\\share\\img.png"', posix, "\\\\server\\share\\img.png"],
    ["C:\\Users\\a\\shot.png", win, "C:\\Users\\a\\shot.png"],
    ['"C:\\Users\\my shot.png"', win, "C:\\Users\\my shot.png"],
    ["\\\\server\\share\\shot.png", win, "\\\\server\\share\\shot.png"],
    [".\\shot.png", win, "C:\\work\\sub\\shot.png"],
    ["..\\shot.png", win, "C:\\work\\shot.png"],
    ["~\\shot.png", win, "C:\\Users\\a\\shot.png"],
    ["file:///C:/Users/a/shot.png", win, "C:\\Users\\a\\shot.png"],
  ])("accepts %j (%o)", (text, opts, expected) => {
    expect(parsePastedPath(text, opts)).toBe(expected);
  });

  it.each([
    ["fix the bug", posix],
    ["a.png", posix],
    ["/tmp/a.png\n/tmp/b.png", posix],
    ["", posix],
    ["file://remote-host/tmp/a.png", posix],
    ["~\\shot.png", posix],
    ["shot.png", win],
  ])("rejects %j (%o)", (text, opts) => {
    expect(parsePastedPath(text, opts)).toBeNull();
  });
});

describe("detectImageMimeType", () => {
  it.each([
    ["PNG", PNG_FILE_BYTES, "image/png"],
    ["JPEG", JPEG_BYTES, "image/jpeg"],
    ["WebP", WEBP_BYTES, "image/webp"],
    ["plain text", Buffer.from("hello world, not an image"), null],
    ["RIFF without WEBP", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]), null],
    ["truncated PNG", PNG_FILE_BYTES.subarray(0, 5), null],
    ["truncated JPEG", JPEG_BYTES.subarray(0, 2), null],
    ["truncated WebP", WEBP_BYTES.subarray(0, 10), null],
    ["empty", new Uint8Array(), null],
  ])("%s → %s", (_name, bytes, expected) => {
    expect(detectImageMimeType(bytes)).toBe(expected);
  });
});

describe("pasted image files", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-image-path-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function put(name: string, bytes: Buffer | string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
  }
  const image = (bytes: Buffer, mimeType: string): PromptImage => ({ data: bytes.toString("base64"), mimeType });
  type Mode = "sync" | "async";
  const load = (mode: Mode, text: string, options?: { imagesSupported?: boolean }) =>
    mode === "sync"
      ? Promise.resolve().then(() => imageFromPastedText(text, options))
      : imageFromPastedTextAsync(text, options);
  const denied = (): Error => fail({ code: "EACCES" }, "EACCES: permission denied");

  describe.each<Mode>(["sync", "async"])("imageFromPastedText (%s)", (mode) => {
    it.each<[string, (mode: Mode) => string, PromptImage | null | { code: ClipboardErrorCode }]>([
      ["a .png file", () => put("a.png", PNG_FILE_BYTES), image(PNG_FILE_BYTES, "image/png")],
      ["an upper-case .JPG file", () => put("b.JPG", JPEG_BYTES), image(JPEG_BYTES, "image/jpeg")],
      ["a .jpeg file", () => put("c.jpeg", JPEG_BYTES), image(JPEG_BYTES, "image/jpeg")],
      ["a .webp file", () => put("d.webp", WEBP_BYTES), image(WEBP_BYTES, "image/webp")],
      [
        "a file:// URL with a space",
        () => pathToFileURL(put("my shot.png", PNG_FILE_BYTES)).href,
        image(PNG_FILE_BYTES, "image/png"),
      ],
      [
        "a .png holding JPEG bytes (MIME from magic bytes)",
        () => put("mislabeled.png", JPEG_BYTES),
        image(JPEG_BYTES, "image/jpeg"),
      ],
      ["a .png holding text", () => put("fake.png", "just some text"), { code: "failed" }],
      [
        "a .png that can't be read",
        (m) => {
          const file = put("locked.png", PNG_FILE_BYTES);
          if (m === "sync") {
            vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
              throw denied();
            });
          } else {
            vi.spyOn(fs.promises, "readFile").mockRejectedValueOnce(denied());
          }
          return file;
        },
        { code: "failed" },
      ],
      ["a missing .png", () => path.join(dir, "missing.png"), null],
      ["a .txt file", () => put("notes.txt", "hi"), null],
      [
        "a directory named .png",
        () => (fs.mkdirSync(path.join(dir, "folder.png")), path.join(dir, "folder.png")),
        null,
      ],
      ["ordinary text", () => "hello world", null],
    ])("%s", async (_name, setup, expected) => {
      const result = load(mode, setup(mode));
      if (expected !== null && "code" in expected) {
        await expect(result).rejects.toBeInstanceOf(ClipboardError);
        await expect(result).rejects.toMatchObject(expected);
      } else {
        await expect(result).resolves.toEqual(expected);
      }
    });
  });

  it("does not read the file when images are unsupported", async () => {
    const file = put("a.png", PNG_FILE_BYTES);
    const readSync = vi.spyOn(fs, "readFileSync");
    const readAsync = vi.spyOn(fs.promises, "readFile");
    expect(() => imageFromPastedText(file, { imagesSupported: false })).toThrow(
      new ClipboardError(IMAGES_UNSUPPORTED_MESSAGE),
    );
    await expect(imageFromPastedTextAsync(file, { imagesSupported: false })).rejects.toThrow(
      IMAGES_UNSUPPORTED_MESSAGE,
    );
    expect(readSync).not.toHaveBeenCalled();
    expect(readAsync).not.toHaveBeenCalled();
  });

  it("refuses a pasted image file over 20 MB without reading it", async () => {
    const big = put("huge.png", PNG_FILE_BYTES);
    fs.truncateSync(big, MAX_IMAGE_BYTES + 1);
    const readSync = vi.spyOn(fs, "readFileSync");
    const readAsync = vi.spyOn(fs.promises, "readFile");
    expect(() => imageFromPastedText(big)).toThrow(expect.objectContaining({ code: "too_large" }));
    await expect(imageFromPastedTextAsync(big)).rejects.toMatchObject({ code: "too_large" });
    expect(readSync).not.toHaveBeenCalled();
    expect(readAsync).not.toHaveBeenCalled();
  });

  it("re-verifies buffer length after readFile to guard against TOCTOU growth", async () => {
    const file = put("toctou.png", PNG_FILE_BYTES);
    const smallStat = { isFile: () => true, size: PNG_FILE_BYTES.length } as fs.Stats;
    vi.spyOn(fs, "statSync").mockReturnValueOnce(smallStat);
    vi.spyOn(fs, "readFileSync").mockReturnValueOnce(HUGE_PNG);
    expect(() => imageFromPastedText(file)).toThrow(expect.objectContaining({ code: "too_large" }));

    vi.spyOn(fs.promises, "stat").mockResolvedValueOnce(smallStat);
    vi.spyOn(fs.promises, "readFile").mockResolvedValueOnce(HUGE_PNG);
    await expect(imageFromPastedTextAsync(file)).rejects.toMatchObject({ code: "too_large" });
  });
});

function entry(id: string, role: TranscriptEntry["role"], text: string): TranscriptEntry {
  return { id, role, text, toolCalls: [], blocks: [] };
}

describe("extractCopyTargets", () => {
  it("returns [] for an empty transcript or one without assistant text", () => {
    expect(extractCopyTargets([])).toEqual([]);
    expect(extractCopyTargets([entry("u1", "user", "hello"), entry("a1", "assistant", "   ")])).toEqual([]);
  });

  it("returns 1 target for a single plain assistant reply", () => {
    const targets = extractCopyTargets([entry("u1", "user", "hi"), entry("a1", "assistant", "Hello there!")]);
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

function enoent(): Error {
  return Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
}

function recordingWriteRunner(impl: (cmd: string, args: readonly string[], input: string) => void | Error): {
  run: WriteCommandRunner;
  calls: Array<[string, readonly string[], string]>;
} {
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
