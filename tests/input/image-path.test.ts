import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectImageMimeType,
  imageFromPastedText,
  parsePastedPath,
} from "../../src/input/image-path.js";
import { ClipboardImageError, IMAGES_UNSUPPORTED_MESSAGE } from "../../src/input/clipboard.js";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([4, 0, 0, 0]),
  Buffer.from("WEBP"),
  Buffer.from([1, 2]),
]);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-image-path-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("parsePastedPath", () => {
  const opts = { cwd: "/work", home: "/home/me" };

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
      ["a.png", "image/png", PNG_BYTES],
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
    fs.writeFileSync(spaced, PNG_BYTES);
    expect(imageFromPastedText(pathToFileURL(spaced).href)?.mimeType).toBe("image/png");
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
    expect(detectImageMimeType(PNG_BYTES)).toBe("image/png");
    expect(detectImageMimeType(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageMimeType(WEBP_BYTES)).toBe("image/webp");
  });

  it("returns null for plain text and truncated headers", () => {
    expect(detectImageMimeType(Buffer.from("hello world, not an image"))).toBeNull();
    expect(detectImageMimeType(PNG_BYTES.subarray(0, 5))).toBeNull();
    expect(detectImageMimeType(JPEG_BYTES.subarray(0, 2))).toBeNull();
    expect(detectImageMimeType(WEBP_BYTES.subarray(0, 10))).toBeNull();
    expect(detectImageMimeType(new Uint8Array())).toBeNull();
  });
});

describe("imageFromPastedText magic bytes and unsupported agy", () => {
  it("does not read the file when images are unsupported", () => {
    const file = path.join(dir, "a.png");
    fs.writeFileSync(file, PNG_BYTES);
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
