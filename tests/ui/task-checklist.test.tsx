import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { TaskChecklist } from "../../src/ui/TaskChecklist.js";
import { ActivityDock } from "../../src/ui/ActivityDock.js";
import { createSessionState } from "../../src/store/session-store.js";
import type { TaskStep } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const eight: TaskStep[] = Array.from({ length: 8 }, (_, i) => ({
  title: `s${i + 1}`,
  status: i < 6 ? "done" : i === 6 ? "in_progress" : "pending",
}));

async function frame(node: React.JSX.Element): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(node);
  });
  return inst.lastFrame() ?? "";
}

describe("TaskChecklist", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders header and rows with glyphs", async () => {
    const out = await frame(
      <TaskChecklist
        running
        maxRows={10}
        steps={[
          { title: "a", status: "done" },
          { title: "b", status: "in_progress" },
          { title: "c", status: "pending" },
        ]}
      />,
    );
    expect(out.split("\n")).toEqual(["1/3 steps · Working...", "✓ a", "● b", "○ c"]);
  });

  it("frozen header has no Working", async () => {
    const out = await frame(<TaskChecklist maxRows={5} steps={[{ title: "a", status: "done" }]} />);
    expect(out.split("\n")).toEqual(["1/1 steps", "✓ a"]);
  });

  it("collapses earlier steps: 8 steps at maxRows 4", async () => {
    const out = await frame(<TaskChecklist maxRows={4} steps={eight} />);
    expect(out.split("\n")).toEqual(["6/8 steps", "⋮ 6 earlier", "● s7", "○ s8"]);
  });

  it("keeps the in-progress step visible even when it does not fit", async () => {
    const out = await frame(<TaskChecklist maxRows={2} steps={eight} />);
    expect(out).toContain("● s7");
  });
});

describe("ActivityDock", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders nothing without steps or without rows", async () => {
    const s = createSessionState("s", "/w");
    expect(await frame(<ActivityDock session={s} maxRows={6} />)).toBe("");
    expect(
      await frame(<ActivityDock session={{ ...s, taskSteps: eight }} maxRows={0} />),
    ).toBe("");
  });

  it("shows the live checklist", async () => {
    const s = { ...createSessionState("s", "/w"), taskSteps: eight };
    expect(await frame(<ActivityDock session={s} maxRows={4} />)).toContain("⋮ 6 earlier");
  });
});
