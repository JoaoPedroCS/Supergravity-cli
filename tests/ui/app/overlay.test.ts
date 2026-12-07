import { describe, expect, it } from "vitest";
import { isBlockingOverlay, type Overlay } from "../../../src/ui/app/overlay.js";

describe("isBlockingOverlay", () => {
  it("is false when no overlay is open", () => {
    expect(isBlockingOverlay(null)).toBe(false);
  });

  it.each<Overlay>([
    { kind: "picker", picker: "model" },
    { kind: "context" },
    { kind: "settings", tab: "usage" },
    { kind: "sessions", focus: "open" },
    { kind: "sessions", focus: "resume", resumeFilter: "abc" },
  ])("is true for %j", (overlay) => {
    expect(isBlockingOverlay(overlay)).toBe(true);
  });
});
