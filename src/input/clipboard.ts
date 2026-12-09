import { execFile, spawn } from "node:child_process";
import { IMAGES_UNSUPPORTED_MESSAGE } from "../acp/agent-info.js";
import type { PromptImage } from "../types/acp.js";
import { errorMessage } from "../util/guards.js";

/** Runs a command and resolves with its stdout bytes; rejects on spawn failure or non-zero exit. */
export type CommandRunner = (cmd: string, args: readonly string[]) => Promise<Buffer>;

/** Runs a command with stdin text; rejects on spawn failure or non-zero exit. */
export type WriteCommandRunner = (
  cmd: string,
  args: readonly string[],
  input: string,
) => Promise<void>;

/** A clipboard read failed in a way the user should see. */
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

/** @deprecated Use ClipboardError. */
export class ClipboardImageError extends ClipboardError {
  override name = "ClipboardImageError";
}

/** A clipboard write failed in a way the user should see. */
export class ClipboardWriteError extends Error {
  override name = "ClipboardWriteError";
}

/** Result of reading the system clipboard: either a PNG image or UTF-8 text. */
export type ClipboardContent =
  | { kind: "image"; image: PromptImage }
  | { kind: "text"; text: string };

export { IMAGES_UNSUPPORTED_MESSAGE };

const CLIPBOARD_TIMEOUT_MS = 5000;
/** Largest image we attach; bigger ones are refused instead of sent. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const WL_PASTE: [string, string[]] = ["wl-paste", ["--no-newline", "--type", "image/png"]];
const XCLIP: [string, string[]] = ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]];
const WL_PASTE_TEXT: [string, string[]] = ["wl-paste", ["--no-newline"]];
const XCLIP_TEXT: [string, string[]] = ["xclip", ["-selection", "clipboard", "-o"]];
const WL_COPY: [string, string[]] = ["wl-copy", []];
const XCLIP_WRITE: [string, string[]] = ["xclip", ["-selection", "clipboard"]];
const clipboardBackends = new Map<string, "wayland" | "x11">();

export function clearClipboardBackendCache(): void {
  clipboardBackends.clear();
}

const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: "buffer", maxBuffer: MAX_IMAGE_BYTES + 1, timeout: CLIPBOARD_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

export const defaultWriteRunner: WriteCommandRunner = (cmd, args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, [...args], { stdio: ["pipe", "ignore", "ignore"] });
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
      } catch {
        // Ignore kill error on timeout cleanup.
      }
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
          signal
            ? `Command '${cmd}' killed by ${signal}`
            : `Command '${cmd}' exited with code ${code ?? "unknown"}`,
        ),
      );
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

function isMissingCommand(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function selectClipboardCandidates(
  env: NodeJS.ProcessEnv,
  wayland: [string, string[]],
  x11: [string, string[]],
): Array<[string, string[]]> {
  const candidates: Array<[string, string[]]> = [];
  if (env.WAYLAND_DISPLAY) candidates.push(wayland);
  if (env.DISPLAY) candidates.push(x11);
  if (candidates.length === 0) candidates.push(wayland, x11);
  const cachedBackend = clipboardBackends.get(backendCacheKey(env));
  if (cachedBackend) {
    const cached = candidates.find(([cmd]) => cmd === (cachedBackend === "wayland" ? "wl-paste" : "xclip") || cmd === (cachedBackend === "wayland" ? "wl-copy" : "xclip"));
    if (cached) {
      return [cached, ...candidates.filter((candidate) => candidate !== cached)];
    }
  }
  return candidates;
}

function backendCacheKey(env: NodeJS.ProcessEnv): string {
  return `${env.WAYLAND_DISPLAY ?? ""}\0${env.DISPLAY ?? ""}`;
}

function rememberBackend(env: NodeJS.ProcessEnv, cmd: string): void {
  clipboardBackends.set(backendCacheKey(env), cmd === "wl-paste" || cmd === "wl-copy" ? "wayland" : "x11");
}

/**
 * Read a PNG image from the system clipboard with `wl-paste` (Wayland) or `xclip` (X11).
 * Throws a `ClipboardImageError` with a user-facing message when there is no image or no tool.
 */
export async function readClipboardImage({
  env = process.env,
  run = defaultRunner,
}: { env?: NodeJS.ProcessEnv; run?: CommandRunner } = {}): Promise<PromptImage> {
  const candidates = selectClipboardCandidates(env, WL_PASTE, XCLIP);

  for (const [cmd, args] of candidates) {
    let bytes: Buffer;
    try {
      bytes = await run(cmd, args);
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new ClipboardImageError("The clipboard image is too large (max 20 MB)", "too_large");
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "EACCES" || (error as NodeJS.ErrnoException | null)?.code === "EIO") {
        throw new ClipboardImageError(`Could not read the clipboard: ${errorMessage(error)}`, "failed");
      }
      throw new ClipboardImageError("No image in the clipboard", "no_content");
    }
    rememberBackend(env, cmd);
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new ClipboardImageError("The clipboard image is too large (max 20 MB)", "too_large");
    }
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new ClipboardImageError("No image in the clipboard", "no_content");
    }
    return { data: bytes.toString("base64"), mimeType: "image/png" };
  }
  throw new ClipboardImageError(
    "Install wl-clipboard (wl-paste) or xclip to paste images",
    "no_tool",
  );
}

/**
 * Read UTF-8 text from the system clipboard with `wl-paste` (Wayland) or `xclip` (X11).
 * Throws a `ClipboardImageError` when the clipboard is empty or no tool is available.
 */
export async function readClipboardText({
  env = process.env,
  run = defaultRunner,
}: { env?: NodeJS.ProcessEnv; run?: CommandRunner } = {}): Promise<string> {
  const candidates = selectClipboardCandidates(env, WL_PASTE_TEXT, XCLIP_TEXT);

  for (const [cmd, args] of candidates) {
    let bytes: Buffer;
    try {
      bytes = await run(cmd, args);
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new ClipboardImageError("Clipboard content is too large", "too_large");
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "EACCES" || (error as NodeJS.ErrnoException | null)?.code === "EIO") {
        throw new ClipboardImageError(`Could not read the clipboard: ${errorMessage(error)}`, "failed");
      }
      throw new ClipboardImageError("Clipboard is empty", "no_content");
    }
    rememberBackend(env, cmd);
    const text = bytes.toString("utf8");
    if (text.length === 0) {
      throw new ClipboardImageError("Clipboard is empty", "no_content");
    }
    return text;
  }
  throw new ClipboardImageError(
    "Install wl-clipboard (wl-paste) or xclip to paste from clipboard",
    "no_tool",
  );
}

/**
 * Read clipboard content, preferring a PNG image and falling back to UTF-8 text.
 * Throws a `ClipboardImageError` only when neither image nor text can be read.
 */
export async function readClipboardContent(
  options: { env?: NodeJS.ProcessEnv; run?: CommandRunner } = {},
): Promise<ClipboardContent> {
  try {
    const image = await readClipboardImage(options);
    return { kind: "image", image };
  } catch (imageError) {
    if (
      imageError instanceof ClipboardImageError &&
      imageError.code === "too_large"
    ) {
      throw imageError;
    }
    const text = await readClipboardText(options);
    return { kind: "text", text };
  }
}

/**
 * Write UTF-8 text to the system clipboard with `wl-copy` (Wayland) or `xclip` (X11).
 * Throws a `ClipboardWriteError` when no tool is available or writing fails.
 */
export async function writeClipboardText(
  text: string,
  { env = process.env, run = defaultWriteRunner }: { env?: NodeJS.ProcessEnv; run?: WriteCommandRunner } = {},
): Promise<void> {
  const candidates = selectClipboardCandidates(env, WL_COPY, XCLIP_WRITE);

  for (const [cmd, args] of candidates) {
    try {
      await run(cmd, args, text);
      rememberBackend(env, cmd);
      return;
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      throw new ClipboardWriteError(`Failed to copy to clipboard: ${errorMessage(error)}`);
    }
  }
  throw new ClipboardWriteError("Install wl-clipboard (wl-copy) or xclip to copy to clipboard");
}
