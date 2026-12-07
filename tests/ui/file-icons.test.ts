import { describe, expect, it } from "vitest";
import stringWidth from "string-width";
import { iconForPath } from "../../src/ui/file-icons.js";

const EXTS = ["py", "md", "ts", "tsx", "js", "jsx", "json", "sh", "rs", "go", "css", "html", "yml", "yaml"];

describe("iconForPath", () => {
  it("unicode icons are non-empty, single-width BMP characters", () => {
    for (const ext of [...EXTS, "unknown"]) {
      const icon = iconForPath(`a.${ext}`, "unicode");
      expect(icon).not.toBe("");
      expect(stringWidth(icon)).toBe(1);
      expect(icon.codePointAt(0)!).toBeLessThanOrEqual(0xffff);
    }
    expect(stringWidth(iconForPath("src", "unicode", true))).toBe(1);
  });

  it("off returns an empty string", () => {
    expect(iconForPath("a.ts", "off")).toBe("");
    expect(iconForPath("src", "off", true)).toBe("");
  });

  it("nerd mode differs from unicode and folders differ from files", () => {
    expect(iconForPath("a.py", "nerd")).not.toBe(iconForPath("a.py", "unicode"));
    expect(iconForPath("d", "unicode", true)).not.toBe(iconForPath("d", "unicode"));
    expect(iconForPath("A.PY", "unicode")).toBe(iconForPath("a.py", "unicode"));
  });
});
