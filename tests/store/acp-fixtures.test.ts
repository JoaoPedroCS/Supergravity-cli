import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import { extractSteps, stepProgress, stepsFromPlanEntries } from "../../src/store/task-steps.js";
import { extractSubagent, parseToolCall } from "../../src/store/tool-call-model.js";
import type { SessionState, ToolCallRecord } from "../../src/types/acp.js";
import { absPath, sid } from "../helpers/ids.js";

const S1 = sid("s1");

type Updates = Array<Record<string, unknown>>;
function loadFixture<T = { updates: Updates }>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/acp/${name}`, import.meta.url), "utf8")) as T;
}
const toolCalls = loadFixture("tool-calls-1.5.25.json");
const liveSteps = loadFixture<{ updates: Updates; replayUpdates: Updates }>("task-steps-live.json");

function replay(updates: Updates): ToolCallRecord[] {
  const m = new Map<string, ToolCallRecord>();
  for (const u of updates) {
    const id = u.toolCallId as string;
    m.set(id, parseToolCall(u, m.get(id)));
  }
  return [...m.values()];
}

function newStore(): SessionStore {
  const store = new SessionStore();
  store.upsertSession(createSessionState(S1, absPath("/ws")));
  return store;
}

function stepBlocks(s: SessionState): Array<{ steps: Array<{ title: string; status: string }> }> {
  return [...s.entries, ...(s.activeTurn ? [s.activeTurn] : [])]
    .flatMap((e) => e.blocks)
    .filter((b) => b.kind === "steps") as never;
}

const stepsCall = (id: string, statuses: string[]) => ({
  sessionUpdate: "tool_call",
  toolCallId: id,
  name: "update_steps",
  title: "Run update_steps",
  status: "in_progress",
  args: { steps: statuses.map((status, i) => ({ title: `step ${i + 1}`, status })) },
});

describe("parseToolCall", () => {
  const records = replay(toolCalls.updates);

  it.each([
    {
      row: "successful run_command",
      pick: (r: ToolCallRecord) => r.title === "ls -la",
      expected: {
        name: "run_command",
        kind: "execute",
        summary: "List directory contents",
        exitCode: 0,
        status: "completed",
        locations: [],
      },
      absent: ["hasValidSteps", "subagent"],
    },
    {
      row: "non-zero exit code kept although agy reports completed",
      pick: (r: ToolCallRecord) => r.title === "cat nonexistent-file.txt",
      expected: { exitCode: 1, status: "completed", summary: "Read nonexistent file" },
      absent: [],
    },
    {
      row: "write_file locations, kind and diff paths",
      pick: (r: ToolCallRecord) => r.name === "write_file" && r.diffPaths?.includes("/ws/summary.txt") === true,
      expected: { kind: "edit", locations: ["/ws/summary.txt"], diffPaths: ["/ws/summary.txt"] },
      absent: [],
    },
    {
      row: "update_steps as a plain tool record",
      pick: (r: ToolCallRecord) => r.name === "update_steps",
      expected: { kind: "other", locations: [], hasValidSteps: true },
      absent: ["subagent"],
    },
  ])("replays tool-calls-1.5.25.json: $row", ({ pick, expected, absent }) => {
    const rec = records.find(pick);
    expect(rec).toMatchObject(expected);
    for (const key of absent) expect(rec![key as keyof ToolCallRecord]).toBeUndefined();
  });

  it.each([
    {
      row: "rawInput.toolSummary fallback",
      update: { toolCallId: "a", rawInput: { toolSummary: "Raw" } },
      expected: { toolCallId: "a", summary: "Raw", locations: [] },
      absent: [],
    },
    {
      row: "malformed fields are ignored",
      update: {
        toolCallId: "a",
        locations: "x",
        content: 5,
        kind: "bogus",
        rawOutput: { exit_code: 1.5 },
        args: "nope",
      },
      expected: { locations: [] },
      absent: ["kind", "exitCode", "diffPaths", "summary"],
    },
  ])("parses a lone payload without throwing: $row", ({ update, expected, absent }) => {
    const rec = parseToolCall(update);
    expect(rec).toMatchObject(expected);
    for (const key of absent) expect(rec[key as keyof ToolCallRecord]).toBeUndefined();
  });

  it("merges updates over an existing record, keeping its id when the update has none", () => {
    const first = parseToolCall({
      toolCallId: "a",
      name: "run_command",
      kind: "execute",
      args: { toolSummary: "S" },
      locations: [{ path: "/x" }],
    });
    const next = parseToolCall({ toolCallId: "a", status: "completed", rawOutput: { exit_code: 2 } }, first);
    expect(next).toMatchObject({
      toolCallId: "a",
      name: "run_command",
      kind: "execute",
      summary: "S",
      locations: ["/x"],
      exitCode: 2,
      status: "completed",
    });
    expect(parseToolCall({ status: "failed" }, next)).toMatchObject({ toolCallId: "a", status: "failed" });
  });
});

describe("extractSubagent", () => {
  it.each([
    { row: "TypeName", name: "swarm", title: "", args: { TypeName: "research" }, role: "research" },
    { row: "args.name", name: "swarm", title: "", args: { action: "add", name: "worker-9" }, role: "worker-9" },
    {
      row: "blank Role falls to toolSummary",
      name: "swarm",
      title: "",
      args: { Role: "", toolSummary: "Do it" },
      role: "Do it",
    },
    { row: "title", name: "run_workflow", title: "Run swarm", args: {}, role: "Run swarm" },
    { row: "tool name last", name: "invoke_subagent", title: "", args: {}, role: "invoke_subagent" },
    { row: "swarm action other than add", name: "swarm", title: "t", args: { action: "title", name: "x" }, role: null },
    { row: "non-subagent tool", name: "run_command", title: "t", args: { Role: "nope" }, role: null },
  ])("role from $row", ({ name, title, args, role }) => {
    const update = { toolCallId: "x", name, title, args };
    const rec = parseToolCall(update);
    expect(extractSubagent(rec, update)).toEqual(role === null ? null : { role });
    expect(rec.subagent).toEqual(role === null ? undefined : { role });
  });

  it.each([
    { fixture: "subagent-tool-calls.json", roles: ["Directory Lister"] },
    { fixture: "swarm-live.json", roles: ["worker-1", "worker-2", "monitor"] },
  ])("replays $fixture: subagent roles survive the completing update", ({ fixture, roles }) => {
    const subagents = replay(loadFixture(fixture).updates).filter((r) => r.subagent !== undefined);
    expect(subagents.map((r) => r.subagent!.role)).toEqual(roles);
    expect(subagents.every((r) => r.status === "completed")).toBe(true);
  });
});

describe("task steps parsing", () => {
  const rec = (name = "update_steps"): ToolCallRecord => ({
    toolCallId: "t",
    name,
    title: "",
    status: "in_progress",
    locations: [],
  });

  it.each([
    { item: { title: "a", status: "done" }, step: { title: "a", status: "done" } },
    { item: { title: "a", status: "completed" }, step: { title: "a", status: "done" } },
    { item: { title: "a", status: "in_progress" }, step: { title: "a", status: "in_progress" } },
    { item: { title: "a", status: "failed" }, step: { title: "a", status: "failed" } },
    { item: { title: "a", status: "skipped" }, step: { title: "a", status: "skipped" } },
    { item: { title: "a", status: "cancelled" }, step: { title: "a", status: "cancelled" } },
    { item: { title: "a", status: "blocked" }, step: { title: "a", status: "pending" } },
    { item: { title: "a", status: 42 }, step: { title: "a", status: "pending" } },
    { item: { title: "a" }, step: { title: "a", status: "pending" } },
    {
      item: { title: "a", id: "s1", description: "why" },
      step: { title: "a", status: "pending", id: "s1", description: "why" },
    },
    { item: { title: "a", id: "", description: "" }, step: { title: "a", status: "pending" } },
    { item: { title: "", status: "done" }, step: null },
    { item: "not-an-object", step: null },
  ])("maps step $item", ({ item, step }) => {
    expect(extractSteps(rec(), { args: { steps: [item] } })).toEqual(step === null ? [] : [step]);
  });

  it.each([
    {
      row: "rawInput fallback",
      name: "update_steps",
      raw: { rawInput: { steps: [{ title: "b", status: "done" }] } },
      titles: ["b"],
    },
    {
      row: "args before rawInput",
      name: "update_steps",
      raw: { args: { steps: [{ title: "a" }] }, rawInput: { steps: [{ title: "b" }] } },
      titles: ["a"],
    },
    { row: "other tool", name: "run_command", raw: { args: { steps: [] } }, titles: null },
    { row: "non-array steps", name: "update_steps", raw: { args: { steps: "nope" } }, titles: null },
    { row: "no input", name: "update_steps", raw: {}, titles: null },
  ])("extractSteps source: $row", ({ name, raw, titles }) => {
    const steps = extractSteps(rec(name), raw);
    expect(steps === null ? null : steps.map((s) => s.title)).toEqual(titles);
  });

  it("preserves parsed steps on a record after oversized rawInput is omitted", () => {
    const parsed = parseToolCall({
      toolCallId: "s-huge",
      name: "update_steps",
      rawInput: { steps: [{ title: "Keep me", status: "in_progress", description: "x".repeat(70_000) }] },
    });
    expect(parsed.rawInput).toBeUndefined();
    expect(parsed.rawInputOmitted).toBe(true);
    expect(parsed.hasValidSteps).toBe(true);
    expect(extractSteps(parsed, {})).toMatchObject([{ title: "Keep me", status: "in_progress" }]);
  });
});

describe("task steps in the store", () => {
  it("empty steps clear the dock; plan entries render as steps", () => {
    const store = newStore();
    store.beginTurn(S1, "go");
    store.applySessionUpdate(S1, stepsCall("a", ["pending"]));
    expect(store.getSession(S1)!.taskSteps).toHaveLength(1);
    store.applySessionUpdate(S1, stepsCall("b", []));
    expect(store.getSession(S1)!.taskSteps).toBeNull();
    store.applySessionUpdate(S1, {
      sessionUpdate: "plan",
      entries: [
        { content: "x", status: "completed", priority: "low" },
        { content: "y", status: "in_progress" },
        { content: "z", status: "pending" },
      ],
    });
    const steps = store.getSession(S1)!.taskSteps!;
    expect(steps).toEqual([
      { title: "x", status: "done" },
      { title: "y", status: "in_progress" },
      { title: "z", status: "pending" },
    ]);
    expect(stepProgress(steps)).toEqual({ done: 1, total: 3 });
    expect(stepsFromPlanEntries(undefined)).toBeNull();
  });

  it("turn 2 starts fresh and turn 1's frozen block is unchanged; resetTranscript clears", () => {
    const store = newStore();
    store.beginTurn(S1, "one");
    store.applySessionUpdate(S1, stepsCall("a", ["done", "in_progress"]));
    store.completeTurn(S1, "end_turn");
    store.beginTurn(S1, "two");
    expect(store.getSession(S1)!.taskSteps).toBeNull();
    store.applySessionUpdate(S1, stepsCall("b", ["pending"]));
    store.completeTurn(S1, "end_turn");
    expect(stepBlocks(store.getSession(S1)!).map((b) => b.steps.length)).toEqual([2, 1]);
    store.beginTurn(S1, "three");
    store.applySessionUpdate(S1, stepsCall("c", ["pending"]));
    store.resetTranscript(S1);
    expect(store.getSession(S1)!.taskSteps).toBeNull();
  });

  it("replays tool-calls-1.5.25.json live: the dock tracks each checklist and freezes the last at turn end", () => {
    const store = newStore();
    store.beginTurn(S1, "go");
    const seen: string[] = [];
    for (const u of toolCalls.updates) {
      store.applySessionUpdate(S1, u);
      if (u.sessionUpdate === "tool_call" && u.name === "update_steps") {
        seen.push(
          store
            .getSession(S1)!
            .taskSteps!.map((s) => s.status[0])
            .join(""),
        );
      }
    }
    expect(seen).toEqual(["ipp", "dip", "ddi", "ddd"]);
    expect(store.getSession(S1)!.activeTurn!.toolCalls).toHaveLength(10);
    store.completeTurn(S1, "end_turn");
    const s = store.getSession(S1)!;
    expect(s.taskSteps).toBeNull();
    expect(stepBlocks(s).map((b) => b.steps.map((x) => x.status))).toEqual([["done", "done", "done"]]);
  });

  const finalSteps = [
    { title: "Step 1", status: "done" },
    { title: "Step 2", status: "failed" },
    { title: "Step 3", status: "skipped" },
    { title: "Step 4", status: "done" },
  ];

  it("replays task-steps-live.json live: every status maps and the last checklist freezes once", () => {
    const store = newStore();
    store.beginTurn(S1, "go");
    const snapshots: string[][] = [];
    for (const u of liveSteps.updates) {
      store.applySessionUpdate(S1, u);
      if (u.sessionUpdate === "tool_call") {
        snapshots.push(store.getSession(S1)!.taskSteps!.map((s) => s.status));
      }
    }
    expect(snapshots).toEqual([
      ["in_progress", "pending", "pending", "pending"],
      ["done", "failed", "skipped", "in_progress"],
      ["done", "failed", "skipped", "done"],
    ]);
    store.completeTurn(S1, "end_turn");
    const s = store.getSession(S1)!;
    expect(s.taskSteps).toBeNull();
    expect(stepBlocks(s).map((b) => b.steps)).toEqual([finalSteps]);
  });

  it("replays task-steps-live.json on session/load: each replayed turn keeps its last checklist once", () => {
    const store = newStore();
    for (const prompt of ["run steps", "run them again"]) {
      store.applySessionUpdate(S1, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: prompt },
      });
      for (const u of liveSteps.replayUpdates) store.applySessionUpdate(S1, u);
    }
    store.finishLoad(S1, {} as never, { replayed: true });
    const s = store.getSession(S1)!;
    expect(s.taskSteps).toBeNull();
    expect(stepBlocks(s).map((b) => b.steps)).toEqual([finalSteps, finalSteps]);
  });
});
