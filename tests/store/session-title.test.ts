import { describe, expect, it } from "vitest";
import {
  FIRST_PROMPT_TITLE_MAX_CHARS,
  UNTITLED_SESSION_LABEL,
  getFirstUserPrompt,
  isUuidLike,
  resolveSessionDisplayTitle,
} from "../../src/store/session-title.js";
import type { TranscriptEntry } from "../../src/types/acp.js";

function makeEntry(
  role: TranscriptEntry["role"],
  text: string,
  id = "e-1",
): TranscriptEntry {
  return { id, role, text, toolCalls: [], blocks: [] };
}

describe("session-title helpers (#32)", () => {
  describe("isUuidLike", () => {
    it("detects standard lowercase and uppercase UUIDs", () => {
      expect(isUuidLike("0b720136-543b-4c7d-9b3e-1234567890ab")).toBe(true);
      expect(isUuidLike("0B720136-543B-4C7D-9B3E-1234567890AB")).toBe(true);
    });

    it("rejects non-UUID strings and malformed UUIDs", () => {
      expect(isUuidLike("")).toBe(false);
      expect(isUuidLike("s-1")).toBe(false);
      expect(isUuidLike("Fix auth bug")).toBe(false);
      expect(isUuidLike("0b720136-543b-4c7d-9b3e-1234567890a")).toBe(false);
      expect(isUuidLike("0b720136-543b-4c7d-9b3e-1234567890ab-extra")).toBe(false);
    });
  });

  describe("getFirstUserPrompt", () => {
    it("returns undefined when there are no non-whitespace user entries", () => {
      expect(getFirstUserPrompt([])).toBeUndefined();
      expect(
        getFirstUserPrompt([
          makeEntry("system", "Connected", "e-1"),
          makeEntry("user", "   \n\t ", "e-2"),
          makeEntry("assistant", "Hello", "e-3"),
        ]),
      ).toBeUndefined();
    });

    it("returns the first non-whitespace user prompt", () => {
      expect(
        getFirstUserPrompt([
          makeEntry("system", "Notice", "e-1"),
          makeEntry("user", "   ", "e-2"),
          makeEntry("user", "First real prompt", "e-3"),
          makeEntry("user", "Second prompt", "e-4"),
        ]),
      ).toBe("First real prompt");
    });
  });

  describe("resolveSessionDisplayTitle", () => {
    it("prefers overrideTitle over agent title and firstPrompt", () => {
      expect(
        resolveSessionDisplayTitle({
          sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
          title: "Agent title",
          firstPrompt: "First prompt",
          overrideTitle: "  My Custom Title  ",
        }),
      ).toEqual({ text: "My Custom Title", isPlaceholder: false });
    });

    it("uses agent title when non-empty and not equal to sessionId or UUID", () => {
      expect(
        resolveSessionDisplayTitle({
          sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
          title: "  Refactor header layout  ",
          firstPrompt: "First prompt",
          overrideTitle: "   ",
        }),
      ).toEqual({ text: "Refactor header layout", isPlaceholder: false });
    });

    it("ignores raw UUIDs and sessionId in title and falls back to firstPrompt", () => {
      expect(
        resolveSessionDisplayTitle({
          sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
          title: "0b720136-543b-4c7d-9b3e-1234567890ab",
          firstPrompt: "Explain the ACP client",
        }),
      ).toEqual({ text: "Explain the ACP client", isPlaceholder: false });

      expect(
        resolveSessionDisplayTitle({
          sessionId: "custom-raw-id",
          title: "custom-raw-id",
          firstPrompt: "Explain the ACP client",
        }),
      ).toEqual({ text: "Explain the ACP client", isPlaceholder: false });

      expect(
        resolveSessionDisplayTitle({
          sessionId: "s-1",
          title: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
          firstPrompt: "Explain the ACP client",
        }),
      ).toEqual({ text: "Explain the ACP client", isPlaceholder: false });
    });

    it("collapses whitespace in firstPrompt and truncates at 40 codepoints with ellipsis", () => {
      const exact40 = "a".repeat(FIRST_PROMPT_TITLE_MAX_CHARS);
      expect(
        resolveSessionDisplayTitle({
          sessionId: "s-1",
          firstPrompt: `  ${exact40}\n\t `,
        }),
      ).toEqual({ text: exact40, isPlaceholder: false });

      const over40 = "Refactor   the\nauthentication   middleware   for   sessions";
      const resolved = resolveSessionDisplayTitle({
        sessionId: "s-1",
        firstPrompt: over40,
      });
      expect(resolved.isPlaceholder).toBe(false);
      expect(Array.from(resolved.text)).toHaveLength(FIRST_PROMPT_TITLE_MAX_CHARS);
      expect(resolved.text).toBe("Refactor the authentication middleware …");

      // Emoji / multi-byte codepoints are never split across surrogate halves.
      const emojis = "🚀".repeat(45);
      const emojiResolved = resolveSessionDisplayTitle({
        sessionId: "s-1",
        firstPrompt: emojis,
      });
      expect(Array.from(emojiResolved.text)).toHaveLength(
        FIRST_PROMPT_TITLE_MAX_CHARS,
      );
      expect(emojiResolved.text).toBe(`${"🚀".repeat(39)}…`);
    });

    it("falls back to placeholder 'New session' when no title or prompt exists", () => {
      expect(
        resolveSessionDisplayTitle({
          sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
          title: null,
          firstPrompt: "   \n ",
        }),
      ).toEqual({ text: UNTITLED_SESSION_LABEL, isPlaceholder: true });

      expect(
        resolveSessionDisplayTitle({
          sessionId: "0b720136-543b-4c7d-9b3e-1234567890ab",
          title: "0b720136-543b-4c7d-9b3e-1234567890ab",
        }),
      ).toEqual({ text: "New session", isPlaceholder: true });
    });
  });
});
