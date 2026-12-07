import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import { extractSteps, stepProgress, stepsFromPlanEntries } from "../../src/store/task-steps.js";
import type { ToolCallRecord } from "../../src/types/acp.js";

const fixture = JSON.parse(
  readFileSync(new URL("../fixtures/acp/tool-calls-1.5.25.json", import.meta.url), "utf8"),
) as { updates: Array<Record<string, unknown>> };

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
