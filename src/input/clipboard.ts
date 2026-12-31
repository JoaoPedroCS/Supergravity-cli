import { execFile, spawn } from "node:child_process";
import { IMAGES_UNSUPPORTED_MESSAGE } from "../acp/agent-info.js";
import type { PromptImage } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";

export type CommandRunner = (cmd: string, args: readonly string[]) => Promise<Buffer>;

export type WriteCommandRunner = (cmd: string, args: readonly string[], input: string) => Promise<void>;

export type ClipboardErrorCode = "too_large" | "no_tool" | "no_content" | "failed";

export class ClipboardError extends Error {
  override name = "ClipboardError";

  constructor(
    message: string,
    readonly code: ClipboardErrorCode = "failed",
  ) {
    super(message);
  }
}

export const ClipboardImageError = ClipboardError;
export type ClipboardImageError = ClipboardError;

export class ClipboardWriteError extends Error {
  override name = "ClipboardWriteError";
}

export type ClipboardContent = { kind: "image"; image: PromptImage } | { kind: "text"; text: string };

export { IMAGES_UNSUPPORTED_MESSAGE };

const CLIPBOARD_TIMEOUT_MS = 5000;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_READ_BUFFER_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const WL_PASTE: ClipboardCandidate = { cmd: "wl-paste", args: ["--no-newline", "--type", "image/png"] };
const XCLIP: ClipboardCandidate = { cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-o"] };
const WL_PASTE_TEXT: ClipboardCandidate = { cmd: "wl-paste", args: ["--no-newline"] };
const XCLIP_TEXT: ClipboardCandidate = { cmd: "xclip", args: ["-selection", "clipboard", "-o"] };
const XSEL_TEXT: ClipboardCandidate = { cmd: "xsel", args: ["--clipboard", "--output"] };
const WL_COPY: ClipboardCandidate = { cmd: "wl-copy", args: [] };
const XCLIP_WRITE: ClipboardCandidate = { cmd: "xclip", args: ["-selection", "clipboard"] };
const XSEL_WRITE: ClipboardCandidate = { cmd: "xsel", args: ["--clipboard", "--input"] };

const MACOS_IMAGE_JXA = [
  'ObjC.import("AppKit");',
  "const pb = $.NSPasteboard.generalPasteboard;",
  "let data = pb.dataForType($.NSPasteboardTypePNG);",
  "if (!data || data.isNil()) {",
  "  const tiff = pb.dataForType($.NSPasteboardTypeTIFF);",
  "  if (tiff && !tiff.isNil()) {",
  "    const rep = $.NSBitmapImageRep.imageRepWithData(tiff);",
  "    if (rep && !rep.isNil()) data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());",
  "  }",
  "}",
  'data && !data.isNil() && data.length > 0 ? data.base64EncodedStringWithOptions(0).js : "";',
].join(" ");

const MACOS_IMAGE_CANDIDATES: readonly ClipboardCandidate[] = [
  { cmd: "pngpaste", args: ["-"] },
  { cmd: "osascript", args: ["-l", "JavaScript", "-e", MACOS_IMAGE_JXA], base64: true },
];
const MACOS_TEXT_CANDIDATES: readonly ClipboardCandidate[] = [{ cmd: "pbpaste", args: [] }];
const MACOS_WRITE_CANDIDATES: readonly ClipboardCandidate[] = [{ cmd: "pbcopy", args: [] }];

const WIN_PS_TEXT_READ =
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }";
const WIN_PS_TEXT_WRITE =
  "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $t = [Console]::In.ReadToEnd(); if ($t.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $t }";
const WIN_PS_IMAGE_READ =
  "Add-Type -AssemblyName System.Windows.Forms; $img = [System.Windows.Forms.Clipboard]::GetImage(); if ($null -eq $img) { exit 1 }; $ms = New-Object System.IO.MemoryStream; try { $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray())) } finally { $ms.Dispose(); $img.Dispose() }";
const WIN_PS_CONTENT_READ =
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $img = $null; try { Add-Type -AssemblyName System.Windows.Forms; $img = [System.Windows.Forms.Clipboard]::GetImage() } catch { $img = $null }; if ($null -ne $img) { $ms = New-Object System.IO.MemoryStream; try { $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); [Console]::Out.Write("IMAGE`n" + [Convert]::ToBase64String($ms.ToArray())) } finally { $ms.Dispose(); $img.Dispose() }; exit 0 }; $t = Get-Clipboard -Raw; if ($null -ne $t -and $t.Length -gt 0) { [Console]::Out.Write("TEXT`n" + $t); exit 0 }; [Console]::Out.Write("EMPTY`n")';

const WIN_IMAGE_CANDIDATES: readonly ClipboardCandidate[] = [
  { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_IMAGE_READ], base64: true },
  { cmd: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_IMAGE_READ], base64: true },
];
const WIN_TEXT_CANDIDATES: readonly ClipboardCandidate[] = [
  { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_TEXT_READ] },
  { cmd: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_TEXT_READ] },
];
const WIN_CONTENT_CANDIDATES: readonly ClipboardCandidate[] = [
  { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_CONTENT_READ] },
  { cmd: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_CONTENT_READ] },
];
const WIN_WRITE_CANDIDATES: readonly ClipboardCandidate[] = [
  { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_TEXT_WRITE] },
  { cmd: "pwsh", args: ["-NoProfile", "-NonInteractive", "-Command", WIN_PS_TEXT_WRITE] },
];

type ClipboardCandidate = { cmd: string; args: readonly string[]; base64?: boolean };
export type ClipboardOptions = { env?: NodeJS.ProcessEnv; run?: CommandRunner; platform?: NodeJS.Platform };
export type ClipboardWriteOptions = {
  env?: NodeJS.ProcessEnv;
  run?: WriteCommandRunner;
  platform?: NodeJS.Platform;
  writeStdout?: (data: string) => void;
};

const clipboardBackends = new Map<string, "wayland" | "x11">();

export function clearClipboardBackendCache(): void {
  clipboardBackends.clear();
}

const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: "buffer", maxBuffer: MAX_READ_BUFFER_BYTES, timeout: CLIPBOARD_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export const defaultWriteRunner: WriteCommandRunner = (cmd, args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(new Error(`Command '${cmd}' timed out after ${CLIPBOARD_TIMEOUT_MS}ms`));
    }, CLIPBOARD_TIMEOUT_MS);
    timer.unref?.();

    child.once("error", finish);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(
        new Error(
          signal ? `Command '${cmd}' killed by ${signal}` : `Command '${cmd}' exited with code ${code ?? "unknown"}`,
        ),
      );
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

type ClipboardExecError = NodeJS.ErrnoException & {
  killed?: boolean;
  signal?: string;
};

function isMissingCommand(error: unknown): boolean {
  return (error as ClipboardExecError | null)?.code === "ENOENT";
}

function isTimedOut(error: unknown): boolean {
  const err = error as ClipboardExecError | null;
  return Boolean(err?.killed || err?.signal === "SIGTERM");
}

function classifyReadError(error: unknown, messages: { tooLarge: string; noContent: string }): ClipboardError {
  const code = (error as ClipboardExecError | null)?.code;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new ClipboardError(messages.tooLarge, "too_large");
  }
  if (code === "EACCES" || code === "EIO" || isTimedOut(error)) {
    return new ClipboardError(`Could not read the clipboard: ${errorMessage(error)}`, "failed");
  }
  return new ClipboardError(messages.noContent, "no_content");
}

function selectPosixCandidates(
  env: NodeJS.ProcessEnv,
  wayland: ClipboardCandidate,
  x11: readonly ClipboardCandidate[],
): ClipboardCandidate[] {
  const candidates: ClipboardCandidate[] = [];
  if (env.WAYLAND_DISPLAY) candidates.push(wayland);
  if (env.DISPLAY) candidates.push(...x11);
  if (candidates.length === 0) candidates.push(wayland, ...x11);
  const cachedBackend = clipboardBackends.get(backendCacheKey(env));
  if (cachedBackend === "wayland" && candidates.includes(wayland)) {
    return [wayland, ...candidates.filter((candidate) => candidate !== wayland)];
  }
  if (cachedBackend === "x11") {
    const x11Present = x11.filter((candidate) => candidates.includes(candidate));
    if (x11Present.length > 0) {
      return [...x11Present, ...candidates.filter((candidate) => !x11Present.includes(candidate))];
    }
  }
  return candidates;
}

function backendCacheKey(env: NodeJS.ProcessEnv): string {
  return `${env.WAYLAND_DISPLAY ?? ""}\0${env.DISPLAY ?? ""}`;
}

function rememberBackend(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, cmd: string): void {
  if (platform === "darwin" || platform === "win32") return;
  clipboardBackends.set(backendCacheKey(env), cmd === "wl-paste" || cmd === "wl-copy" ? "wayland" : "x11");
}

function candidatesFor(
  kind: "image" | "text" | "write",
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): readonly ClipboardCandidate[] {
  if (platform === "darwin") {
    if (kind === "image") return MACOS_IMAGE_CANDIDATES;
    return kind === "text" ? MACOS_TEXT_CANDIDATES : MACOS_WRITE_CANDIDATES;
  }
  if (platform === "win32") {
    if (kind === "image") return WIN_IMAGE_CANDIDATES;
    return kind === "text" ? WIN_TEXT_CANDIDATES : WIN_WRITE_CANDIDATES;
  }
  if (kind === "image") return selectPosixCandidates(env, WL_PASTE, [XCLIP]);
  return kind === "text"
    ? selectPosixCandidates(env, WL_PASTE_TEXT, [XCLIP_TEXT, XSEL_TEXT])
    : selectPosixCandidates(env, WL_COPY, [XCLIP_WRITE, XSEL_WRITE]);
}

function noToolMessage(kind: "image" | "text" | "write", platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    if (kind === "image") return "Clipboard image paste requires pngpaste or osascript";
    return kind === "text" ? "Clipboard paste requires pbpaste" : "Clipboard copy requires pbcopy";
  }
  if (platform === "win32") {
    if (kind === "image") return "PowerShell (powershell.exe or pwsh) is required to paste images from the clipboard";
    return kind === "text"
      ? "PowerShell (powershell.exe or pwsh) is required to paste from the clipboard"
      : "PowerShell (powershell.exe or pwsh) is required to copy to the clipboard";
  }
  if (kind === "image") return "Install wl-clipboard (wl-paste) or xclip to paste images";
  return kind === "text"
    ? "Install wl-clipboard (wl-paste), xclip, or xsel to paste from clipboard"
    : "Install wl-clipboard (wl-copy), xclip, or xsel to copy to clipboard";
}

async function readClipboardBytes(
  candidates: readonly ClipboardCandidate[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  run: CommandRunner,
  messages: { tooLarge: string; noContent: string; noTool: string },
): Promise<{ bytes: Buffer; candidate: ClipboardCandidate }> {
  let lastError: ClipboardError | null = null;
  for (const candidate of candidates) {
    let bytes: Buffer;
    try {
      bytes = await run(candidate.cmd, candidate.args);
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      const failure = classifyReadError(error, messages);
      if (
        lastError === null ||
        lastError.code === "no_content" ||
        (lastError.code !== "too_large" && failure.code !== "no_content")
      ) {
        lastError = failure;
      }
      continue;
    }
    rememberBackend(platform, env, candidate.cmd);
    return { bytes, candidate };
  }
  throw lastError ?? new ClipboardError(messages.noTool, "no_tool");
}

export async function readClipboardImage({
  env = process.env,
  run = defaultRunner,
  platform = process.platform,
}: ClipboardOptions = {}): Promise<PromptImage> {
  const { bytes: rawBytes, candidate } = await readClipboardBytes(
    candidatesFor("image", platform, env),
    platform,
    env,
    run,
    {
      tooLarge: "The clipboard image is too large (max 20 MB)",
      noContent: "No image in the clipboard",
      noTool: noToolMessage("image", platform),
    },
  );
  let bytes = rawBytes;
  if (candidate.base64) {
    const encoded = rawBytes.toString("utf8").trim();
    if (!encoded) {
      throw new ClipboardError("No image in the clipboard", "no_content");
    }
    bytes = Buffer.from(encoded, "base64");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ClipboardError("The clipboard image is too large (max 20 MB)", "too_large");
  }
  if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new ClipboardError("No image in the clipboard", "no_content");
  }
  return { data: bytes.toString("base64"), mimeType: "image/png" };
}

export async function readClipboardText({
  env = process.env,
  run = defaultRunner,
  platform = process.platform,
}: ClipboardOptions = {}): Promise<string> {
  const { bytes } = await readClipboardBytes(candidatesFor("text", platform, env), platform, env, run, {
    tooLarge: "Clipboard content is too large",
    noContent: "Clipboard is empty",
    noTool: noToolMessage("text", platform),
  });
  const text = bytes.toString("utf8");
  if (text.length === 0) {
    throw new ClipboardError("Clipboard is empty", "no_content");
  }
  return text;
}

function parseWindowsTaggedContent(bytes: Buffer): ClipboardContent {
  const raw = bytes.toString("utf8");
  if (raw.length === 0 || raw === "EMPTY\n" || raw === "EMPTY\r\n") {
    throw new ClipboardError("Clipboard is empty", "no_content");
  }
  if (raw.startsWith("IMAGE\n") || raw.startsWith("IMAGE\r\n")) {
    const encoded = raw.slice(raw.indexOf("\n") + 1).trim();
    if (!encoded) {
      throw new ClipboardError("Could not read the clipboard: empty image payload", "failed");
    }
    const decoded = Buffer.from(encoded, "base64");
    if (decoded.length > MAX_IMAGE_BYTES) {
      throw new ClipboardError("The clipboard image is too large (max 20 MB)", "too_large");
    }
    if (!decoded.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new ClipboardError("Could not read the clipboard: malformed image payload", "failed");
    }
    return { kind: "image", image: { data: decoded.toString("base64"), mimeType: "image/png" } };
  }
  if (raw.startsWith("TEXT\n") || raw.startsWith("TEXT\r\n")) {
    const prefixLen = raw.startsWith("TEXT\n") ? "TEXT\n".length : "TEXT\r\n".length;
    const text = raw.slice(prefixLen);
    if (text.length === 0) {
      throw new ClipboardError("Clipboard is empty", "no_content");
    }
    return { kind: "text", text };
  }
  throw new ClipboardError("Could not read the clipboard: malformed probe tag", "failed");
}

async function readWindowsClipboardContent(run: CommandRunner): Promise<ClipboardContent> {
  for (const candidate of WIN_CONTENT_CANDIDATES) {
    let bytes: Buffer;
    try {
      bytes = await run(candidate.cmd, candidate.args);
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      throw classifyReadError(error, {
        tooLarge: "The clipboard image is too large (max 20 MB)",
        noContent: "Clipboard is empty",
      });
    }
    return parseWindowsTaggedContent(bytes);
  }
  throw new ClipboardError(noToolMessage("text", "win32"), "no_tool");
}

export async function readClipboardContent(options: ClipboardOptions = {}): Promise<ClipboardContent> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return readWindowsClipboardContent(options.run ?? defaultRunner);
  }
  try {
    const image = await readClipboardImage(options);
    return { kind: "image", image };
  } catch (imageError) {
    if (imageError instanceof ClipboardError && imageError.code === "too_large") {
      throw imageError;
    }
    const text = await readClipboardText(options);
    return { kind: "text", text };
  }
}

const OSC52_MAX_BYTES = 100 * 1024;

function writeOsc52Fallback(text: string, env: NodeJS.ProcessEnv, writeStdout?: (data: string) => void): boolean {
  const writer =
    writeStdout ??
    (process.stdout.isTTY
      ? (seq: string) => {
          process.stdout.write(seq);
        }
      : undefined);
  if (!writer) return false;
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength > OSC52_MAX_BYTES) return false;
  const osc = `\x1b]52;c;${buf.toString("base64")}\x07`;
  writer(env.TMUX ? `${osc}\x1bPtmux;\x1b${osc}\x1b\\` : osc);
  return true;
}

export async function writeClipboardText(
  text: string,
  { env = process.env, run = defaultWriteRunner, platform = process.platform, writeStdout }: ClipboardWriteOptions = {},
): Promise<boolean> {
  const candidates = candidatesFor("write", platform, env);
  let lastNonMissingError: unknown = null;

  for (const candidate of candidates) {
    try {
      await run(candidate.cmd, candidate.args, text);
      rememberBackend(platform, env, candidate.cmd);
      return false;
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      lastNonMissingError = error;
    }
  }
  if (env.TMUX) {
    try {
      await run("tmux", ["load-buffer", "-w", "-"], text);
      // With tmux's set-clipboard off, load-buffer only fills the tmux buffer; the wrapped
      // OSC 52 still reaches the system clipboard when allow-passthrough is on.
      writeOsc52Fallback(text, env, writeStdout);
      return false;
    } catch (error) {
      if (!isMissingCommand(error)) {
        lastNonMissingError = error;
      }
    }
  }
  if (writeOsc52Fallback(text, env, writeStdout)) {
    return true;
  }
  if (lastNonMissingError !== null) {
    throw new ClipboardWriteError(`Failed to copy to clipboard: ${errorMessage(lastNonMissingError)}`);
  }
  throw new ClipboardWriteError(noToolMessage("write", platform));
}
