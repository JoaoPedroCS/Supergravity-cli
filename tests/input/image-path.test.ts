import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageFromPastedText, parsePastedPath } from "../../src/input/image-path.js";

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
    const bytes = Buffer.from([1, 2, 3, 4]);
    const cases: Array<[string, string]> = [
      ["a.png", "image/png"],
      ["b.JPG", "image/jpeg"],
      ["c.jpeg", "image/jpeg"],
      ["d.webp", "image/webp"],
    ];
    for (const [name, mimeType] of cases) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, bytes);
      expect(imageFromPastedText(file)).toEqual({ data: bytes.toString("base64"), mimeType });
    }
    const spaced = path.join(dir, "my shot.png");
    fs.writeFileSync(spaced, bytes);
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
