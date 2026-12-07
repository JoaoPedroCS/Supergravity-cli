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
    expect(out.split("\n")).toEqual(["6/8 steps · +7 hidden", "● s7"]);
  });

  it("indicates omitted steps at maxRows 2 and maxRows 3", async () => {
    const five: TaskStep[] = Array.from({ length: 5 }, (_, i) => ({
      title: `step-${i + 1}`,
      status: i < 2 ? "done" : i === 2 ? "in_progress" : "pending",
    }));
    const out2 = await frame(<TaskChecklist maxRows={2} steps={five} />);
    expect(out2.split("\n")).toEqual(["2/5 steps · +4 hidden", "● step-3"]);

    const out3 = await frame(<TaskChecklist maxRows={3} steps={five} />);
    expect(out3.split("\n")).toEqual(["2/5 steps", "⋮ 2 earlier · 2 more", "● step-3"]);
  });
});

describe("TaskChecklist row cap", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("collapses trailing pending steps: 20 steps, active at index 1, maxRows 6", async () => {
    const steps: TaskStep[] = Array.from({ length: 20 }, (_, i) => ({
      title: `p${i}`,
      status: i === 0 ? "done" : i === 1 ? "in_progress" : "pending",
    }));
    const lines = (await frame(<TaskChecklist maxRows={6} steps={steps} />)).split("\n");
    expect(lines).toEqual(["1/20 steps", "⋮ 1 earlier", "● p1", "○ p2", "○ p3", "⋮ 16 more"]);
  });

  it("never exceeds maxRows and handles degenerate sizes", async () => {
    for (let rows = 1; rows <= 12; rows += 1) {
      const out = await frame(<TaskChecklist maxRows={rows} steps={eight} />);
      expect(out.split("\n").length).toBeLessThanOrEqual(rows);
      if (rows >= 2) expect(out).toContain("● s7");
    }
    expect(await frame(<TaskChecklist maxRows={0} steps={eight} />)).toBe("");
    expect((await frame(<TaskChecklist maxRows={1} steps={eight} />)).split("\n")).toEqual(["6/8 steps"]);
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
