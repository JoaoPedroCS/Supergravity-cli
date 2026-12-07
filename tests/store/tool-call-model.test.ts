import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractSubagent, parseToolCall } from "../../src/store/tool-call-model.js";
import type { ToolCallRecord } from "../../src/types/acp.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/acp/tool-calls-1.5.25.json", import.meta.url), "utf8"),
) as { updates: Array<Record<string, unknown>> };

function replay(): Map<string, ToolCallRecord> {
  const m = new Map<string, ToolCallRecord>();
  for (const u of fixture.updates) {
    const id = u.toolCallId as string;
    m.set(id, parseToolCall(u, m.get(id)));
  }
  return m;
}

describe("parseToolCall", () => {
  it("parses a successful run_command from the 1.5.25 fixture", () => {
    const rec = [...replay().values()].find((r) => r.title === "ls -la")!;
    expect(rec).toMatchObject({
      name: "run_command",
      kind: "execute",
      summary: "List directory contents",
      exitCode: 0,
      status: "completed",
      locations: [],
    });
    expect(rec.steps).toBeUndefined();
    expect(rec.subagent).toBeUndefined();
  });

  it("keeps a non-zero exit code (agy reports status completed)", () => {
    const rec = [...replay().values()].find((r) => r.title === "cat nonexistent-file.txt")!;
    expect(rec.exitCode).toBe(1);
    expect(rec.summary).toBe("Read nonexistent file");
  });

  it("parses write_file locations, kind and diff paths", () => {
    const rec = [...replay().values()].find(
      (r) => r.name === "write_file" && r.diffPaths?.includes("/ws/summary.txt"),
    )!;
    expect(rec.kind).toBe("edit");
    expect(rec.locations).toEqual(["/ws/summary.txt"]);
    expect(rec.diffPaths).toEqual(["/ws/summary.txt"]);
  });

  it("parses update_steps as a plain tool record", () => {
    const rec = [...replay().values()].find((r) => r.name === "update_steps")!;
    expect(rec.kind).toBe("other");
    expect(rec.locations).toEqual([]);
  });

  it("falls back to rawInput.toolSummary", () => {
    const rec = parseToolCall({ toolCallId: "a", rawInput: { toolSummary: "Raw" } });
    expect(rec.summary).toBe("Raw");
  });

  it("tolerates malformed payloads without throwing", () => {
    const rec = parseToolCall({
      toolCallId: "a",
      locations: "x",
      content: 5,
      kind: "bogus",
      rawOutput: { exit_code: 1.5 },
      args: "nope",
    });
    expect(rec.locations).toEqual([]);
    expect(rec.kind).toBeUndefined();
    expect(rec.exitCode).toBeUndefined();
    expect(rec.diffPaths).toBeUndefined();
    expect(rec.summary).toBeUndefined();
  });

  it("merges updates over an existing record", () => {
    const first = parseToolCall({
      toolCallId: "a",
      name: "run_command",
      kind: "execute",
      args: { toolSummary: "S" },
      locations: [{ path: "/x" }],
    });
    const next = parseToolCall({ toolCallId: "a", status: "completed", rawOutput: { exit_code: 2 } }, first);
    expect(next).toMatchObject({
      name: "run_command",
      kind: "execute",
      summary: "S",
      locations: ["/x"],
      exitCode: 2,
      status: "completed",
    });
  });
});

describe("extractSubagent", () => {
  const sub = JSON.parse(
    readFileSync(new URL("../fixtures/acp/subagent-tool-calls.json", import.meta.url), "utf8"),
  ) as { updates: Array<Record<string, unknown>> };

  it("takes the role from args.Role in the 1.5.25 invoke_subagent fixture", () => {
    const first = sub.updates[0]!;
    const rec = parseToolCall(first);
    expect(rec.subagent).toEqual({ role: "Directory Lister" });
    expect(extractSubagent(rec, first)).toEqual({ role: "Directory Lister" });
    expect(parseToolCall(sub.updates[1]!, rec)).toMatchObject({
      status: "completed",
      subagent: { role: "Directory Lister" },
    });
  });

  it("falls back to TypeName, toolSummary and title", () => {
    const mk = (args: Record<string, unknown>, title = "") =>
      parseToolCall({ toolCallId: "x", name: "swarm", title, args });
    expect(mk({ TypeName: "research" }).subagent?.role).toBe("research");
    expect(mk({ Role: "", toolSummary: "Do it" }).subagent?.role).toBe("Do it");
    expect(mk({}, "Run swarm").subagent?.role).toBe("Run swarm");
  });

  it("returns null for non-subagent tools", () => {
    const u = { toolCallId: "x", name: "run_command", args: { Role: "nope" } };
    expect(extractSubagent(parseToolCall(u), u)).toBeNull();
    expect(parseToolCall(u).subagent).toBeUndefined();
  });
});
