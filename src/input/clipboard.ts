import { execFile } from "node:child_process";
import type { PromptImage } from "../types/acp.js";

/** Runs a command and resolves with its stdout bytes; rejects on spawn failure or non-zero exit. */
export type CommandRunner = (cmd: string, args: readonly string[]) => Promise<Buffer>;

/** A clipboard read failed in a way the user should see. */
export class ClipboardImageError extends Error {
  override name = "ClipboardImageError";
}

/** Shown when the user tries to attach an image but agy did not advertise image prompts. */
export const IMAGES_UNSUPPORTED_MESSAGE = "Images aren't supported by this agy version";

const CLIPBOARD_TIMEOUT_MS = 5000;
/** Largest image we attach; bigger ones are refused instead of sent. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const WL_PASTE: [string, string[]] = ["wl-paste", ["--no-newline", "--type", "image/png"]];
const XCLIP: [string, string[]] = ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]];

const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: "buffer", maxBuffer: MAX_IMAGE_BYTES + 1, timeout: CLIPBOARD_TIMEOUT_MS },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

function isMissingCommand(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Read a PNG image from the system clipboard with `wl-paste` (Wayland) or `xclip` (X11).
 * Throws a `ClipboardImageError` with a user-facing message when there is no image or no tool.
 */
export async function readClipboardImage({
  env = process.env,
  run = defaultRunner,
}: { env?: NodeJS.ProcessEnv; run?: CommandRunner } = {}): Promise<PromptImage> {
  const candidates: Array<[string, string[]]> = [];
  if (env.WAYLAND_DISPLAY) candidates.push(WL_PASTE);
  if (env.DISPLAY) candidates.push(XCLIP);
  if (candidates.length === 0) candidates.push(WL_PASTE, XCLIP);

  for (const [cmd, args] of candidates) {
    let bytes: Buffer;
    try {
      bytes = await run(cmd, args);
    } catch (error) {
      if (isMissingCommand(error)) {
        continue;
      }
      if ((error as NodeJS.ErrnoException | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new ClipboardImageError("The clipboard image is too large (max 20 MB)");
      }
      throw new ClipboardImageError("No image in the clipboard");
    }
    if (bytes.length > MAX_IMAGE_BYTES) {
      throw new ClipboardImageError("The clipboard image is too large (max 20 MB)");
    }
    if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      throw new ClipboardImageError("No image in the clipboard");
    }
    return { data: bytes.toString("base64"), mimeType: "image/png" };
  }
  throw new ClipboardImageError("Install wl-clipboard (wl-paste) or xclip to paste images");
}
