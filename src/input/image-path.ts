import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptImage } from "../types/acp.js";
import { ClipboardImageError, IMAGES_UNSUPPORTED_MESSAGE, MAX_IMAGE_BYTES } from "./clipboard.js";

/** Extensions we treat as candidate image paths; the real type comes from the magic bytes. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** Identify PNG, JPEG or WebP from the leading magic bytes; null for anything else. */
export function detectImageMimeType(
  bytes: Uint8Array,
): "image/png" | "image/jpeg" | "image/webp" | null {
  const startsWith = (offset: number, signature: readonly number[]): boolean =>
    bytes.length >= offset + signature.length &&
    signature.every((byte, i) => bytes[offset + i] === byte);
  if (startsWith(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  if (startsWith(0, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (startsWith(0, [0x52, 0x49, 0x46, 0x46]) && startsWith(8, [0x57, 0x45, 0x42, 0x50])) {
    return "image/webp";
  }
  return null;
}

/**
 * Turn pasted or dragged text into an absolute path, if it looks like a single path:
 * absolute, `~/`, `./`/`../` or `file://`, optionally quoted or shell-escaped
 * (`/my\ shot.png`), as terminals deliver dropped files. Returns null for other text.
 */
export function parsePastedPath(
  text: string,
  options: { cwd?: string; home?: string } = {},
): string | null {
  let candidate = text.trim();
  if (candidate.length === 0 || candidate.includes("\n")) {
    return null;
  }
  const quoted = /^(['"])(.*)\1$/.exec(candidate);
  if (quoted) {
    candidate = quoted[2]!;
  } else if (!candidate.startsWith("file://")) {
    candidate = candidate.replace(/\\(.)/g, "$1");
  }

  if (candidate.startsWith("file://")) {
    try {
      return fileURLToPath(candidate);
    } catch {
      return null;
    }
  }
  if (candidate.startsWith("~/")) {
    return path.join(options.home ?? os.homedir(), candidate.slice(2));
  }
  if (path.isAbsolute(candidate)) {
    return candidate;
  }
  if (candidate.startsWith("./") || candidate.startsWith("../")) {
    return path.resolve(options.cwd ?? process.cwd(), candidate);
  }

  return null;
}

export function isCandidateImagePath(text: string): boolean {
  const filePath = parsePastedPath(text);
  return filePath !== null && IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** Asynchronous counterpart used by prompt pastes so disk reads never block keystrokes. */
export async function imageFromPastedTextAsync(
  text: string,
  options: { cwd?: string; home?: string; imagesSupported?: boolean } = {},
): Promise<PromptImage | null> {
  const filePath = parsePastedPath(text, options);
  if (filePath === null || !IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = await fsPromises.stat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  if (options.imagesSupported === false) {
    throw new ClipboardImageError(IMAGES_UNSUPPORTED_MESSAGE);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new ClipboardImageError(
      `${path.basename(filePath)} is too large to attach (max 20 MB)`,
      "too_large",
    );
  }
  let buf: Buffer;
  try {
    buf = await fsPromises.readFile(filePath);
  } catch (error) {
    throw new ClipboardImageError(
      `Could not read ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
      "failed",
    );
  }
  const detected = detectImageMimeType(buf);
  if (detected === null) {
    throw new ClipboardImageError(
      `Invalid image: ${path.basename(filePath)} is not a PNG, JPEG or WebP file`,
      "failed",
    );
  }
  return { data: buf.toString("base64"), mimeType: detected };
}

/**
 * Load an image attachment from pasted text that is a path to a `.png`, `.jpg`/`.jpeg`
 * or `.webp` file. Returns null when the text is not such a path; throws a
 * `ClipboardImageError` for an image file that cannot be attached.
 */
export function imageFromPastedText(
  text: string,
  options: { cwd?: string; home?: string; imagesSupported?: boolean } = {},
): PromptImage | null {
  const filePath = parsePastedPath(text, options);
  if (filePath === null) {
    return null;
  }
  if (!IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }
  if (options.imagesSupported === false) {
    throw new ClipboardImageError(IMAGES_UNSUPPORTED_MESSAGE);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new ClipboardImageError(
      `${path.basename(filePath)} is too large to attach (max 20 MB)`,
      "too_large",
    );
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch (error) {
    throw new ClipboardImageError(
      `Could not read ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const detected = detectImageMimeType(buf);
  if (detected === null) {
    throw new ClipboardImageError(`Invalid image: ${path.basename(filePath)} is not a PNG, JPEG or WebP file`);
  }
  return { data: buf.toString("base64"), mimeType: detected };
}
