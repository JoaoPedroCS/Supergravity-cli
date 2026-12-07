import { describe, expect, it } from "vitest";
import { AUTH_MESSAGE, formatStartupError, isAuthError } from "../../src/acp/startup-errors.js";

describe("startup errors", () => {
  it("treats code -32000 as an auth failure with login instructions", () => {
    const error = { code: -32000, message: "Authentication required" };
    expect(isAuthError(error)).toBe(true);
    expect(formatStartupError(error).message).toContain("agy acp --login");
    expect(formatStartupError(error).message).toContain(AUTH_MESSAGE);
  });

  it("detects auth failures from stderr text", () => {
    expect(isAuthError(new Error("exited"), "not logged in")).toBe(true);
    expect(isAuthError(new Error("boom"))).toBe(false);
  });

  it("appends stderr to non-auth failures and keeps the original error otherwise", () => {
    expect(formatStartupError(new Error("exited 1"), " bad flag ").message).toBe(
      "Failed to start 'agy acp': exited 1 (bad flag)",
    );
    const original = new Error("plain");
    expect(formatStartupError(original)).toBe(original);
  });
});
