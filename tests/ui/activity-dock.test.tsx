import React, { act } from "react";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { render as inkRender } from "ink";
import { ActivityDock } from "../../src/ui/ActivityDock.js";
import { App, type AcpClientLike } from "../../src/ui/App.js";
import { SessionStore } from "../../src/store/session-store.js";
import { useLayoutBudget } from "../../src/ui/app/use-layout-budget.js";
import type { LocalConfigStore } from "../../src/store/local-config.js";
import { assistantEntry } from "../helpers/entries.js";
import type { SessionState, TaskStep, ToolCallRecord } from "../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const sub = (id: string, role: string, status: ToolCallRecord["status"]): ToolCallRecord => ({
  toolCallId: id,
  name: "invoke_subagent",
  title: "Run invoke_subagent",
  status,
  locations: [],
  subagent: { role },
});

const steps8: TaskStep[] = Array.from({ length: 8 }, (_, i) => ({
  title: `s${i + 1}`,
  status: i < 3 ? "done" : i === 3 ? "in_progress" : "pending",
}));

function makeSession(over: Partial<SessionState> = {}): SessionState {
  return {
    sessionId: "s-1",
    cwd: "/workspace/app",
    title: "T",
    status: "working",
    modelId: "m",
    availableModels: [{ modelId: "m", name: "M" }],
    modeId: "default",
    availableModes: [{ id: "default", name: "Default" }],
    thoughtLevel: "medium",
    availableThoughtLevels: [{ value: "medium", name: "Medium" }],
    availableCommands: [],
    entries: [],
    activeTurn: null,
    pendingPermission: null,
    turnUsage: null,
    contextUsage: null,
    ...over,
  };
}

const turn = (calls: ToolCallRecord[]) =>
  assistantEntry({
    toolCalls: calls,
    blocks: calls.map((c) => ({ kind: "tool_call" as const, toolCallId: c.toolCallId })),
  });

async function frame(node: React.JSX.Element): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(node);
  });
  return inst.lastFrame() ?? "";
}

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
});

describe("ActivityDock subagent strip", () => {
  it("shows one line per running subagent and hides when both complete", async () => {
    const running = makeSession({
      activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
    });
    const out = await frame(<ActivityDock session={running} maxRows={6} />);
    expect(out.split("\n")).toEqual(["◇ Lister · working", "◇ Writer · working"]);

    const done = makeSession({
      activeTurn: turn([sub("a", "Lister", "completed"), sub("b", "Writer", "failed")]),
    });
    expect(await frame(<ActivityDock session={done} maxRows={6} />)).toBe("");
  });

  it("puts the strip below the checklist when everything fits", async () => {
    const s = makeSession({
      taskSteps: steps8.slice(0, 2),
      activeTurn: turn([sub("a", "Lister", "in_progress")]),
    });
    const lines = (await frame(<ActivityDock session={s} maxRows={6} />)).split("\n");
    expect(lines[0]).toContain("2/2 steps");
    expect(lines[lines.length - 1]).toBe("◇ Lister · working");
  });

  it("collapses to one summary line when rows are short, hides at 0 rows", async () => {
    const s = makeSession({
      taskSteps: steps8,
      activeTurn: turn([sub("a", "A", "in_progress"), sub("b", "B", "in_progress")]),
    });
    expect(await frame(<ActivityDock session={s} maxRows={2} />)).toBe("3/8 steps · 2 subagents");
    expect(await frame(<ActivityDock session={s} maxRows={0} />)).toBe("");
  });

  it("windows checklist and subagent strip when maxRows >= 3 instead of collapsing to summary", async () => {
    const s = makeSession({
      taskSteps: steps8.slice(0, 6),
      activeTurn: turn([sub("a", "Lister", "in_progress"), sub("b", "Writer", "pending")]),
    });
    const out = await frame(<ActivityDock session={s} maxRows={5} />);
    const lines = out.split("\n");
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(out).not.toBe("3/6 steps · 2 subagents");
    expect(out).toContain("3/6 steps");
    expect(out).toContain("◇ Lister · working");
    expect(out).toContain("◇ Writer · working");
  });
});

describe("dock budget under the permission modal (Review Focus 5)", () => {
  const perm = (n: number) =>
    ({
      sessionId: "s-1",
      toolCallId: "p",
      options: [
        { optionId: "a", name: "Allow", kind: "allow_once" },
        { optionId: "r", name: "Reject", kind: "reject_once" },
      ].slice(0, n),
    }) as NonNullable<SessionState["pendingPermission"]>;
  const base = {
    rows: 12,
    hasMessages: true,
    hasOverlay: true,
    hasError: false,
    mascotFitsWidth: true,
    bannerRows: 0,
    headerScrollsWithChat: true,
    dockWantedRows: 11,
  };

  it("gives the dock only leftover rows, never stealing from the modal", () => {
    const b = useLayoutBudget({ ...base, pendingPermission: perm(2), permissionDetailLineCount: 0 });
    // 12 - 4 chrome - modal(2 border + 1 title + 3 options) = 2 left
    expect(b.dockMaxRows).toBe(2);
    const long = useLayoutBudget({ ...base, pendingPermission: perm(2), permissionDetailLineCount: 40 });
    expect(long.dockMaxRows).toBe(0);
  });

  it("other overlays keep the dock at 0", () => {
    expect(useLayoutBudget({ ...base, pendingPermission: null }).dockMaxRows).toBe(0);
  });
});

function mockClient(): AcpClientLike {
  return {
    createSession: vi.fn(async () => "s-new"),
    listSessions: vi.fn(async () => []),
    loadSession: vi.fn(async () => {}),
    sendPrompt: vi.fn(async () => {}),
    cancelTurn: vi.fn(async () => {}),
    closeSession: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setConfigOption: vi.fn(async () => {}),
    resolvePermission: vi.fn(),
  };
}

const UNPINNED = { quotaEnabled: true, stickyHeader: false };
const localConfigStore: LocalConfigStore = {
  get: () => UNPINNED,
  setQuotaEnabled: () => UNPINNED,
  setDefaultEffort: () => UNPINNED,
  setStickyHeader: () => UNPINNED,
  setAutoCompactOverride: () => UNPINNED,
};

/** Last frame Ink wrote (everything after the final cursor-home + clear). */
async function realRender(
  session: SessionState,
  rows: number,
  config: LocalConfigStore = localConfigStore,
): Promise<string> {
  const store = new SessionStore({ badgeThrottleMs: 0 });
  store.upsertSession(session);
  store.setActiveSession("s-1");
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows });
  let written = "";
  stdout.on("data", (c: Buffer) => {
    written += c.toString();
  });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  });
  const inst = inkRender(
    React.createElement(App, { store, client: mockClient(), workspaceRoot: "/workspace/app", localConfigStore: config }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
      exitOnCtrlC: false,
      interactive: true,
    },
  );
  await new Promise((r) => setTimeout(r, 200));
  inst.unmount();
  // eslint-disable-next-line no-control-regex
  const lastFrame = written.slice(written.lastIndexOf("\u001b[1;1H\u001b[J"));
  return lastFrame.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

describe("dock at 12 rows with a permission request (real render)", () => {
  const working = (permission: SessionState["pendingPermission"]) =>
    makeSession({
      status: "waiting_approval",
      taskSteps: steps8,
      activeTurn: turn([sub("a", "A", "in_progress"), sub("b", "B", "in_progress")]),
      pendingPermission: permission,
    });

  it("short request: full permission text, one-line dock, prompt visible", async () => {
    const out = await realRender(
      working({
        sessionId: "s-1",
        toolCallId: "p",
        title: "Allow it?",
        options: [
          { optionId: "a", name: "Allow once", kind: "allow_once" },
          { optionId: "r", name: "Reject", kind: "reject_once" },
        ],
      }),
      12,
    );
    const last = out;
    expect(last.split("\n").length).toBeLessThanOrEqual(12);
    expect(last).toContain("Allow it?");
    expect(last).toContain("Allow once");
    expect(last).toContain("Reject");
    expect(last).toContain("3/8 steps · 2 subagents");
    expect(last).toContain("Type a message");
    expect(last).not.toContain("◇ A");
  });

  it("long request: modal untruncated by the dock, dock hidden", async () => {
    const out = await realRender(
      working({
        sessionId: "s-1",
        toolCallId: "p",
        title: "Allow it?",
        name: "run_command",
        rawInput: { CommandLine: Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n") },
        options: [
          { optionId: "a", name: "Allow once", kind: "allow_once" },
          { optionId: "r", name: "Reject", kind: "reject_once" },
        ],
      }),
      12,
    );
    const last = out;
    expect(last).toContain("Allow once");
    expect(last).toContain("Reject");
    expect(last).not.toContain("3/8 steps");
  });
});
