import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseInitializeResponse } from "../../src/acp/agent-info.js";

describe("parseInitializeResponse", () => {
  it("parses the recorded agy 1.5.25 initialize response", () => {
    const fixture = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../fixtures/acp/fork-and-resume.json"), "utf8"),
    ) as { initialize: unknown };
    const info = parseInitializeResponse(fixture.initialize);
    expect(info.version).toBe("1.5.25");
    expect(info.canLogout).toBe(true);
    expect(info.sessionCapabilities).toEqual({ fork: true, resume: true, additionalDirectories: true });
    expect(info.authMethods.map((m) => m.id)).toContain("oauth-personal");
    expect(info.authMethods[0]).toEqual({ id: "oauth-personal", name: "Log in with Google" });
  });

  it("treats missing, null and false capabilities as not advertised", () => {
    const info = parseInitializeResponse({
      agentCapabilities: { sessionCapabilities: { fork: null, resume: false, additionalDirectories: {} } },
    });
    expect(info.sessionCapabilities).toEqual({ fork: false, resume: false, additionalDirectories: true });
    expect(info.canLogout).toBe(false);
    expect(info.authMethods).toEqual([]);
    expect(info.version).toBeUndefined();
  });

  it("never throws on garbage", () => {
    for (const raw of [undefined, null, 5, "x", [], { agentCapabilities: 3, authMethods: [1, { id: 2 }, { id: "a" }] }]) {
      expect(() => parseInitializeResponse(raw)).not.toThrow();
    }
    expect(parseInitializeResponse({ authMethods: [1, { id: "a" }] }).authMethods).toEqual([
      { id: "a", name: "a" },
    ]);
  });
});
