import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App } from "../../src/ui/App.js";
import { QueuedPrompts, queuedPromptRows } from "../../src/ui/QueuedPrompts.js";
import { createConnectedClient, type FakeChildProcess } from "../helpers/fake-agy.js";
import { SHORTCUTS } from "../../src/ui/shortcuts.js";
import { renderTty, waitForFrame } from "../helpers/ui.js";

const UP = "\u001b[A";
const ESC = "\u001b";
const CTRL_C = "\u0003";
const CTRL_X = "\u0018";
const CTRL_ENTER = "\u001b[13;5u";
const prompts = (...texts: string[]) => texts.map((text) => [{ type: "text", text }]);

/**
 * agy over JSON-RPC whose turns stay open until `finish` ends them. A prompt that
 * arrives while its session already has an open turn is recorded in `overlaps`.
 */
async function mountQueue(sessions = 1) {
  const open = new Map<string, { id: number | string; child: FakeChildProcess }>();
  const overlaps: string[] = [];
  let failNext: string | null = null;
  const { server, store, client } = createConnectedClient({
    onSessionPrompt: (msg, child) => {
      const sessionId = String(msg.params?.sessionId);
      if (failNext) {
        child.respondError(msg.id!, -32603, failNext);
        failNext = null;
        return;
      }
      if (open.has(sessionId)) overlaps.push(sessionId);
      open.set(sessionId, { id: msg.id!, child });
    },
  });
  await client.start();
  const ids: string[] = [];
  for (let i = 0; i < sessions; i += 1) ids.push(await client.createSession("/workspace/app"));
  store.setActiveSession(ids[0]!);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App store={store} client={client} workspaceRoot="/workspace/app" />);
  });
  const settle = async (ms = 20) => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });
  };
  /** Writes raw keys; a lone Esc needs Ink's escape-disambiguation delay. */
  const key = async (text: string) => {
    await act(async () => {
      instance.stdin.write(text);
    });
    await settle(text === ESC ? 50 : 20);
  };
  const submit = async (text: string) => {
    await key(text);
    await key("\r");
  };
  const finish = async (sessionId = ids[0]!, stopReason = "end_turn") => {
    const turn = open.get(sessionId);
    open.delete(sessionId);
    turn?.child.respond(turn.id, { stopReason });
    await settle();
  };
  /** Ends the open turn with a JSON-RPC error, leaving the session in "error". */
  const failTurn = async (sessionId = ids[0]!) => {
    const turn = open.get(sessionId);
    open.delete(sessionId);
    turn?.child.respondError(turn.id, -32603, "turn blew up");
    await settle();
  };
  const sent = (sessionId = ids[0]!) => server.prompts.filter((p) => p.sessionId === sessionId).map((p) => p.prompt);
  const frame = () => instance.lastFrame() ?? "";
  const waitFrame = (pattern: RegExp) => vi.waitFor(() => expect(frame()).toMatch(pattern));
  const cancels = () => server.notifications.filter((n) => n.method === "session/cancel").length;
  const history: string[] = [];
  /** Waits until agy has received exactly the prompts so far plus `texts`, each verbatim. */
  const expectSent = (...texts: string[]) => {
    history.push(...texts);
    return vi.waitFor(() => expect(sent()).toEqual(prompts(...history)));
  };
  const expectCancels = (n: number) => vi.waitFor(() => expect(cancels()).toBe(n));
  return {
    server,
    store,
    client,
    ids,
    instance,
    overlaps,
    key,
    submit,
    finish,
    failTurn,
    sent,
    frame,
    waitFrame,
    expectSent,
    expectCancels,
    failNextWith: (message: string) => (failNext = message),
  };
}

describe("prompt queue (real App over JSON-RPC)", () => {
  const stops: Array<() => Promise<void>> = [];
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
    while (stops.length > 0) await stops.pop()!();
  });

  async function mount(sessions = 1) {
    const q = await mountQueue(sessions);
    stops.push(async () => {
      await q.client.stop();
      expect(q.server.invariantErrors).toEqual([]);
    });
    return q;
  }

  it.each(["child", "parent"])("native invoke_subagent with the %s finishing first", async (first) => {
    const q = await mount();
    const sessionId = q.ids[0]!;
    const native = (status: "in_progress" | "completed") =>
      act(async () => {
        q.server.children[0]!.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
            toolCallId: "native",
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            args: { Role: "Sleeper", TypeName: "research" },
            status,
          },
        });
      });

    await q.submit("start");
    await q.expectSent("start");
    await native("in_progress");
    await q.waitFrame(/Sleeper · working/);
    if (first === "parent") {
      await q.finish();
      await q.submit("follow up");
      await q.expectSent("follow up");
      await native("completed");
    } else {
      await q.submit("follow up");
      await q.waitFrame(/1 queued/);
      await native("completed");
      await waitForFrame(q.frame, (frame) => !frame.includes("Sleeper · working") && frame.includes("1 queued"));
      expect(q.sent()).toEqual(prompts("start"));
      await q.finish();
      await q.expectSent("follow up");
    }
    await waitForFrame(q.frame, (frame) => frame.includes("follow up") && !frame.includes("1 queued"));
    await vi.waitFor(() => {
      const session = q.store.getSession(sessionId)!;
      expect(session.entries.flatMap((entry) => entry.toolCalls)).toMatchObject([
        { toolCallId: "native", status: "completed" },
      ]);
      expect(session.activeTurn?.toolCalls).toEqual([]);
    });
    await q.finish();
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.status).toBe("done"));
    expect(q.sent()).toEqual(prompts("start", "follow up"));
    expect(q.overlaps).toEqual([]);
    await q.expectCancels(0);
  });

  it("running turn: queue, ↑ recall, drain, Esc/Ctrl+X interrupt, pause and resume, failed send, force-send", async () => {
    const q = await mount();

    // Enter during a turn queues verbatim; one prompt per turn, in order.
    for (const text of ["first", "second", "third", "fourth"]) await q.submit(text);
    await q.waitFrame(/3 queued/);
    await q.expectSent("first");
    expect(q.frame()).toContain("› second");

    // ↑ on the empty prompt pops the newest queued prompt back into the input.
    await q.key(UP);
    await q.waitFrame(/2 queued/);
    expect(q.frame()).toMatch(/> fourth/);
    await q.key(CTRL_C);
    await vi.waitFor(() => expect(q.frame()).not.toContain("fourth"));

    await q.finish();
    await q.expectSent("second");
    await q.waitFrame(/1 queued/);

    // Esc interrupts (session/cancel), keeps the draft, and the queue pauses.
    await q.key("keep this draft");
    await q.key(ESC);
    await q.expectCancels(1);
    await q.waitFrame(/Interrupting…/);
    expect(q.frame()).toContain("keep this draft");
    await q.finish(undefined, "cancelled");
    await q.waitFrame(/1 queued · paused/);
    expect(q.frame()).toContain("keep this draft");

    // Enter on an empty prompt resumes the paused queue.
    await q.key(CTRL_C);
    await q.submit("");
    await q.expectSent("third");
    await vi.waitFor(() => expect(q.frame()).not.toContain("queued"));

    // A failed queued send goes back to the front, pauses, and shows a banner.
    await q.submit("will fail");
    q.failNextWith("agy went away");
    await q.finish();
    await q.expectSent("will fail");
    await q.waitFrame(/Failed to send queued prompt/);
    expect(q.frame()).toMatch(/1 queued · paused/);
    expect(q.frame()).toContain("› will fail");
    // Store activity re-runs the queue flush synchronously; a paused queue must still hold.
    await act(async () => {
      q.store.appendSystemMessage(q.ids[0]!, "store tick");
      q.store.flushActive();
    });
    await q.waitFrame(/store tick/);
    expect(q.frame()).toMatch(/1 queued · paused/);
    await q.submit("");
    await q.expectSent("will fail");

    // Ctrl+X interrupts even with the slash dropdown open, and keeps the text.
    await q.key("/mod");
    await q.key(CTRL_X);
    await q.expectCancels(2);
    await q.waitFrame(/Interrupting…/);
    expect(q.frame()).toContain("/mod");
    await q.key(CTRL_C);
    await q.finish(undefined, "cancelled");

    // Ctrl+Enter with a draft cancels, waits for the turn to settle, then sends the draft.
    await q.submit("next");
    await q.expectSent("next");
    await q.key("urgent fix");
    await q.key(CTRL_ENTER);
    await q.expectCancels(3);
    await q.finish(undefined, "cancelled");
    await q.expectSent("urgent fix");
    expect(q.frame()).not.toContain("paused");

    // Ctrl+Enter on an empty prompt force-sends the queued head.
    await q.submit("queued head");
    await q.key(CTRL_ENTER);
    await q.expectCancels(4);
    await q.finish(undefined, "cancelled");
    await q.expectSent("queued head");
    expect(q.frame()).not.toMatch(/\d+ queued/);

    // A second force-send re-queues the earlier pending one instead of dropping it.
    await q.key("a");
    await q.key(CTRL_ENTER);
    await q.key("b");
    await q.key(CTRL_ENTER);
    await q.finish(undefined, "cancelled");
    await q.expectSent("b");
    await q.finish();
    await q.expectSent("a");

    // Esc and Ctrl+X drop a pending force-send: the next prompt sent is the probe.
    await q.key("urgent draft");
    await q.key(CTRL_ENTER);
    await q.key(ESC);
    await q.finish(undefined, "cancelled");
    await q.submit("probe");
    await q.submit("queued target");
    await q.key(CTRL_ENTER);
    await q.key(CTRL_X);
    await q.finish(undefined, "cancelled");
    await q.submit("probe 2");
    await q.expectSent("probe", "probe 2");
    expect(q.overlaps).toEqual([]);
  });

  it("a running queue is not paused, empty Enter mid-turn sends nothing, and a send that throws before its turn holds the queue", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("queued one");
    await q.expectSent("first");
    await q.waitFrame(/1 queued/);
    expect(q.frame()).not.toContain("paused");

    // Enter on an empty prompt mid-turn must not resume (send) the queue.
    await q.submit("");
    expect(q.sent()).toEqual(prompts("first"));
    expect(q.frame()).toMatch(/1 queued/);

    // The client rejects before any turn starts, so the status stays idle/done, not "error".
    const sendPrompt = vi.spyOn(q.client, "sendPrompt").mockRejectedValueOnce(new Error("not connected"));
    await q.finish();
    await vi.waitFor(() => expect(sendPrompt).toHaveBeenCalledTimes(1));
    await q.waitFrame(/1 queued · paused/);
    expect(q.store.getSession(q.ids[0]!)?.status).not.toBe("error");
    await act(async () => {
      q.store.appendSystemMessage(q.ids[0]!, "store tick");
      q.store.flushActive();
    });
    await q.waitFrame(/store tick/);
    expect(sendPrompt).toHaveBeenCalledTimes(1);
    expect(q.sent()).toEqual(prompts("first"));
    expect(q.frame()).toMatch(/1 queued · paused/);
    sendPrompt.mockRestore();
    await q.submit("");
    await q.expectSent("queued one");

    // A direct turn that ends in error holds the queue (shown paused) until Enter resumes it.
    await q.finish();
    await q.submit("direct");
    await q.expectSent("direct");
    await q.submit("behind error");
    await q.failTurn();
    await vi.waitFor(() => expect(q.store.getSession(q.ids[0]!)?.status).toBe("error"));
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("first", "queued one", "direct"));
    // The failed direct prompt is restored into the input; clear it, then resume.
    await q.key(CTRL_C);
    await q.submit("");
    await q.expectSent("behind error");
  });

  it("drains a background session's queue when its own turn ends, without blocking other sessions", async () => {
    const q = await mount(2);
    const [a, b] = q.ids as [string, string];
    await q.submit("first");
    await q.submit("queued for a");
    await act(async () => {
      q.store.setActiveSession(b);
    });
    await q.submit("b runs in parallel");
    expect(q.sent(b)).toHaveLength(1);

    await q.finish(a);
    expect(q.sent(a)[1]).toEqual([{ type: "text", text: "queued for a" }]);
    expect(q.frame()).not.toContain("queued");
  });

  it.each<["plain" | "paused backlog" | "failed send" | "session failure"]>([
    ["plain"],
    ["paused backlog"],
    ["failed send"],
    ["session failure"],
  ])("a prompt typed during a hidden Planner ping goes first after one cancel (%s)", async (variant) => {
    const q = await mount();
    const id = q.ids[0]!;
    if (variant === "paused backlog") {
      await q.submit("first");
      await q.submit("old");
      await q.expectSent("first");
      const reject = vi.spyOn(q.client, "sendPrompt").mockRejectedValueOnce(new Error("offline"));
      await q.finish();
      await q.waitFrame(/1 queued · paused/);
      reject.mockRestore();
    }
    const ping = q.client.sendPrompt(id, ".", { internalKeepalive: true }).catch(() => {});
    await q.expectSent(".");
    await q.waitFrame(/Refreshing the Planner cache/);
    if (variant === "failed send") q.failNextWith("prompt refused");
    await q.submit("real one");
    await q.submit("real two");
    await q.expectCancels(1);
    // The ping is still open: nothing else reaches agy until it settles.
    expect(q.sent().at(-1)).toEqual(prompts(".")[0]);
    if (variant === "session failure") q.store.setSessionError(id, "connection lost");
    await q.finish(id, "cancelled");
    await ping;
    if (variant === "session failure") {
      await q.waitFrame(/2 queued · paused/);
      expect(q.sent()).toEqual(prompts("."));
      expect(q.store.getSession(id)?.status).toBe("error");
      return;
    }
    if (variant === "failed send") {
      // The refused prompt is kept at the front of the queue, which waits for the user.
      await q.waitFrame(/2 queued · paused/);
      expect(q.sent().at(-1)).toEqual(prompts("real one")[0]);
      return;
    }
    await q.expectSent("real one");
    await q.waitFrame(variant === "paused backlog" ? /2 queued · paused/ : /1 queued/);
    if (variant === "plain") {
      expect(q.frame()).not.toContain("paused");
      await q.finish();
      await q.expectSent("real two");
    }
    expect(q.overlaps).toEqual([]);
    await q.expectCancels(1);
    expect(q.frame()).not.toMatch(/Interrupted|Refreshing/);
  });

  it("queuedPromptRows counts the title, up to three prompts and an overflow row", () => {
    expect([0, 1, 3, 7].map(queuedPromptRows)).toEqual([0, 2, 4, 5]);
  });
});

describe("prompt queue title", () => {
  it("names the force-send keys from the shortcut catalog in the queue title", async () => {
    const tty = await renderTty(
      React.createElement(QueuedPrompts, { prompts: [{ text: "first" }], paused: false, maxRows: 4 }),
      { columns: 120 },
    );
    await waitForFrame(tty.getLastFrame, (f) => f.includes(`${SHORTCUTS.forceSend.keys} send now`));
    await tty.unmount();
  });

  it("shortens the queue title to whole hints on a narrow terminal", async () => {
    const prompts = [{ text: "first" }, { text: "second" }];
    for (const paused of [false, true]) {
      const tty = await renderTty(React.createElement(QueuedPrompts, { prompts, paused, maxRows: 4 }), { columns: 32 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const title = tty.getLastFrame().split("\n")[0] ?? "";
      expect(title).toContain("2 queued");
      expect(title).not.toContain("…");
      await tty.unmount();
    }
  });
});
