import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PromptImage } from "../types/acp.js";
import { ClipboardImageError, MAX_IMAGE_BYTES } from "./clipboard.js";

const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * Turn pasted or dragged text into an absolute path, if it looks like a single path:
 * absolute, `~/`, `./`/`../` or `file://`, optionally quoted or shell-escaped
 * (`/my\ shot.png`), as terminals deliver dropped files. Returns null for other text.
 */
export function parsePastedPath(
  text: string,
  { cwd = process.cwd(), home = os.homedir() }: { cwd?: string; home?: string } = {},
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
    return path.join(home, candidate.slice(2));
  }
  if (path.isAbsolute(candidate)) {
    return candidate;
  }
  if (candidate.startsWith("./") || candidate.startsWith("../")) {
    return path.resolve(cwd, candidate);
  }
  return null;
}

/**
 * Load an image attachment from pasted text that is a path to a `.png`, `.jpg`/`.jpeg`
 * or `.webp` file. Returns null when the text is not such a path; throws a
 * `ClipboardImageError` for an image file that cannot be attached.
 */
export function imageFromPastedText(
  text: string,
  options: { cwd?: string; home?: string } = {},
): PromptImage | null {
  const filePath = parsePastedPath(text, options);
  if (filePath === null) {
    return null;
  }
  const mimeType = IMAGE_MIME_TYPES[path.extname(filePath).toLowerCase()];
  if (!mimeType) {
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
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new ClipboardImageError(`${path.basename(filePath)} is too large to attach (max 20 MB)`);
  }
  try {
    return { data: fs.readFileSync(filePath).toString("base64"), mimeType };
  } catch (error) {
    throw new ClipboardImageError(
      `Could not read ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
