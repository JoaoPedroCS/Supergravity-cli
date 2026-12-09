import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import { extractSteps, stepProgress, stepsFromPlanEntries } from "../../src/store/task-steps.js";
import { extractSubagent, parseToolCall } from "../../src/store/tool-call-model.js";
import type { ToolCallRecord } from "../../src/types/acp.js";

// Recorded agy wire payloads drive these tests; re-record them on agy updates.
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
    expect(rec.hasValidSteps).toBeUndefined();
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

function newStore(): SessionStore {
  const store = new SessionStore();
  store.upsertSession(createSessionState("s1", "/ws"));
  return store;
}

const stepsCall = (id: string, statuses: string[], extra: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "update_steps",
  title: "Run update_steps",
  status: "in_progress",
  args: { steps: statuses.map((status, i) => ({ title: `step ${i + 1}`, status })) },
  ...extra,
});

describe("task steps parsing", () => {
  const rec = (over: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
    toolCallId: "t",
    name: "update_steps",
    title: "",
    status: "in_progress",
    locations: [],
    ...over,
  });

  it("maps unknown statuses to pending and falls back to rawInput", () => {
    const steps = extractSteps(rec(), {
      rawInput: { steps: [{ title: "a", status: "blocked" }, { title: "b", status: "done" }] },
    });
    expect(steps).toEqual([
      { title: "a", status: "pending" },
      { title: "b", status: "done" },
    ]);
  });

  it("ignores other tools and malformed payloads", () => {
    expect(extractSteps(rec({ name: "run_command" }), { args: { steps: [] } })).toBeNull();
    expect(extractSteps(rec(), { args: { steps: "nope" } })).toBeNull();
    expect(extractSteps(rec(), {})).toBeNull();
  });

  it("maps plan entries", () => {
    expect(
      stepsFromPlanEntries([
        { content: "x", status: "completed", priority: "high" },
        { content: "y", status: "in_progress" },
        { content: "z", status: "pending" },
      ]),
    ).toEqual([
      { title: "x", status: "done" },
      { title: "y", status: "in_progress" },
      { title: "z", status: "pending" },
    ]);
    expect(stepsFromPlanEntries(undefined)).toBeNull();
    expect(stepProgress([{ title: "x", status: "done" }, { title: "y", status: "pending" }])).toEqual({
      done: 1,
      total: 2,
    });
  });
});

describe("task steps in the store", () => {
  it("tracks the real agy fixture and freezes the last checklist at turn end", () => {
    const store = newStore();
    store.beginTurn("s1", "go");
    const seen: string[] = [];
    for (const u of fixture.updates) {
      store.applySessionUpdate("s1", u);
      if (u.sessionUpdate === "tool_call" && u.name === "update_steps") {
        seen.push(store.getSession("s1")!.taskSteps!.map((s) => s.status[0]).join(""));
      }
    }
    expect(seen).toEqual(["ipp", "dip", "ddi", "ddd"]);
    store.completeTurn("s1", "end_turn");
    const s = store.getSession("s1")!;
    expect(s.taskSteps).toBeNull();
    const blocks = s.entries.flatMap((e) => e.blocks).filter((b) => b.kind === "steps");
    expect(blocks).toHaveLength(1);
    const steps = (blocks[0] as { steps: { status: string }[] }).steps;
    expect(steps.filter((x) => x.status === "done")).toHaveLength(3);
  });

  it("empty steps clear the dock; plan updates render as done", () => {
    const store = newStore();
    store.beginTurn("s1", "go");
    store.applySessionUpdate("s1", stepsCall("a", ["pending"]));
    expect(store.getSession("s1")!.taskSteps).toHaveLength(1);
    store.applySessionUpdate("s1", stepsCall("b", []));
    expect(store.getSession("s1")!.taskSteps).toBeNull();
    store.applySessionUpdate("s1", {
      sessionUpdate: "plan",
      entries: [{ content: "x", status: "completed", priority: "low" }],
    });
    expect(store.getSession("s1")!.taskSteps).toEqual([{ title: "x", status: "done" }]);
  });

  it("turn 2 starts fresh and turn 1's frozen block is unchanged; resetTranscript clears", () => {
    const store = newStore();
    store.beginTurn("s1", "one");
    store.applySessionUpdate("s1", stepsCall("a", ["done", "in_progress"]));
    store.completeTurn("s1", "end_turn");
    store.beginTurn("s1", "two");
    expect(store.getSession("s1")!.taskSteps).toBeNull();
    store.applySessionUpdate("s1", stepsCall("b", ["pending"]));
    store.completeTurn("s1", "end_turn");
    const frozen = store
      .getSession("s1")!
      .entries.flatMap((e) => e.blocks)
      .filter((b) => b.kind === "steps") as { steps: unknown[] }[];
    expect(frozen.map((b) => b.steps.length)).toEqual([2, 1]);
    store.beginTurn("s1", "three");
    store.applySessionUpdate("s1", stepsCall("c", ["pending"]));
    store.resetTranscript("s1");
    expect(store.getSession("s1")!.taskSteps).toBeNull();
  });

  it("replayed history keeps each turn's last checklist once", () => {
    const store = newStore();
    const u = (x: Record<string, unknown>) => store.applySessionUpdate("s1", x);
    const user = (t: string) =>
      u({ sessionUpdate: "user_message_chunk", content: { type: "text", text: t } });
    user("one");
    u(stepsCall("a", ["in_progress", "pending"]));
    u(stepsCall("b", ["done", "in_progress"]));
    user("two");
    u(stepsCall("c", ["done"]));
    store.finishLoad("s1", {} as never, { replayed: true });
    const s = store.getSession("s1")!;
    const frozen = [...s.entries, ...(s.activeTurn ? [s.activeTurn] : [])]
      .flatMap((e) => e.blocks)
      .filter((b) => b.kind === "steps") as { steps: { status: string }[] }[];
    expect(frozen).toHaveLength(2);
    expect(frozen[0]!.steps.map((x) => x.status)).toEqual(["done", "in_progress"]);
    expect(s.taskSteps).toBeNull();
  });
});

describe("live task-steps-live.json and swarm-live.json fixtures", () => {
  const liveSteps = JSON.parse(
    readFileSync(new URL("../fixtures/acp/task-steps-live.json", import.meta.url), "utf8"),
  ) as {
    updates: Array<Record<string, unknown>>;
    replayUpdates: Array<Record<string, unknown>>;
  };

  const liveSwarm = JSON.parse(
    readFileSync(new URL("../fixtures/acp/swarm-live.json", import.meta.url), "utf8"),
  ) as { updates: Array<Record<string, unknown>> };

  it("maps every status from task-steps-live.json and freezes them at turn end", () => {
    const store = newStore();
    store.beginTurn("s1", "go");
    const snapshots: string[][] = [];
    for (const u of liveSteps.updates) {
      store.applySessionUpdate("s1", u);
      if (u.sessionUpdate === "tool_call") {
        snapshots.push(store.getSession("s1")!.taskSteps!.map((s) => s.status));
      }
    }
    expect(snapshots).toEqual([
      ["in_progress", "pending", "pending", "pending"],
      ["done", "failed", "skipped", "in_progress"],
      ["done", "failed", "skipped", "done"],
    ]);

    store.completeTurn("s1", "end_turn");
    const s = store.getSession("s1")!;
    expect(s.taskSteps).toBeNull();
    const blocks = s.entries.flatMap((e) => e.blocks).filter((b) => b.kind === "steps");
    expect(blocks).toHaveLength(1);
    expect((blocks[0] as { steps: { status: string }[] }).steps.map((x) => x.status)).toEqual([
      "done",
      "failed",
      "skipped",
      "done",
    ]);
  });

  it("restores checklist blocks on session/load replayUpdates", () => {
    const store = newStore();
    store.applySessionUpdate("s1", {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "run steps" },
    });
    for (const u of liveSteps.replayUpdates) {
      store.applySessionUpdate("s1", u);
    }
    store.finishLoad("s1", {} as never, { replayed: true });
    const s = store.getSession("s1")!;
    expect(s.taskSteps).toBeNull();
    const blocks = [...s.entries, ...(s.activeTurn ? [s.activeTurn] : [])]
      .flatMap((e) => e.blocks)
      .filter((b) => b.kind === "steps") as { steps: { title: string; status: string }[] }[];
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.steps).toEqual([
      { title: "Step 1", status: "done" },
      { title: "Step 2", status: "failed" },
      { title: "Step 3", status: "skipped" },
      { title: "Step 4", status: "done" },
    ]);
  });

  it("maps cancelled and degrades unknown or malformed step statuses safely to pending", () => {
    const steps = extractSteps(
      {
        toolCallId: "t",
        name: "update_steps",
        title: "",
        status: "in_progress",
        locations: [],
      },
      {
        args: {
          steps: [
            { title: "a", status: "cancelled" },
            { title: "b", status: "failed" },
            { title: "c", status: "skipped" },
            { title: "d", status: "totally_unknown" },
            { title: "e", status: 42 },
            { title: "", status: "done" },
            "not-an-object",
          ],
        },
      },
    );
    expect(steps).toEqual([
      { title: "a", status: "cancelled" },
      { title: "b", status: "failed" },
      { title: "c", status: "skipped" },
      { title: "d", status: "pending" },
      { title: "e", status: "pending" },
    ]);
  });

  it("extracts swarm worker roles from swarm-live.json and skips action: title", () => {
    const store = newStore();
    store.beginTurn("s1", "/swarm");
    for (const u of liveSwarm.updates) {
      store.applySessionUpdate("s1", u);
    }
    const calls = store.getSession("s1")!.activeTurn?.toolCalls ?? [];
    const swarmAgents = calls.filter((c) => c.name === "swarm" && c.subagent !== undefined);
    expect(swarmAgents.map((c) => c.subagent?.role)).toEqual([
      "worker-1",
      "worker-2",
      "monitor",
    ]);
  });
});
