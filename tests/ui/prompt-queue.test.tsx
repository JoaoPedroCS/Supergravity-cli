import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App } from "../../src/ui/App.js";
import { queuedPromptRows } from "../../src/ui/QueuedPrompts.js";
import { createConnectedClient, type FakeChildProcess } from "../helpers/fake-agy.js";

/** agy over JSON-RPC whose turns stay open until `finish` ends them. */
async function mountQueue(sessions = 1) {
  const open = new Map<string, { id: number | string; child: FakeChildProcess }>();
  let failNext: string | null = null;
  const { server, store, client } = createConnectedClient({
    onSessionPrompt: (msg, child) => {
      if (failNext) {
        child.respondError(msg.id!, -32603, failNext);
        failNext = null;
        return;
      }
      open.set(String(msg.params?.sessionId), { id: msg.id!, child });
    },
  });
  await client.start();
  const ids: string[] = [];
  for (let i = 0; i < sessions; i += 1) ids.push(await client.createSession("/workspace/app"));
  store.setActiveSession(ids[0]!);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }), {
      columns: 100,
      rows: 35,
    });
  });
  const settle = async () => {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  };
  const submit = async (text: string) => {
    await act(async () => {
      instance.stdin.write(text);
    });
    await act(async () => {
      instance.stdin.write("\r");
    });
    await settle();
  };
  const finish = async (sessionId: string, stopReason = "end_turn") => {
    const turn = open.get(sessionId);
    open.delete(sessionId);
    turn?.child.respond(turn.id, { stopReason });
    await settle();
  };
  const sent = (sessionId = ids[0]!) =>
    server.prompts.filter((p) => p.sessionId === sessionId).map((p) => p.prompt);
  const frame = () => instance.lastFrame() ?? "";
  return {
    server,
    store,
    client,
    ids,
    instance,
    submit,
    finish,
    sent,
    frame,
    settle,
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

  it("queues prompts typed during a turn and sends them verbatim, one per turn, in order", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("second");
    await q.submit("third");
    expect(q.sent()).toHaveLength(1);
    expect(q.frame()).toContain("2 queued");
    expect(q.frame()).toContain("› second");

    await q.finish(q.ids[0]!);
    expect(q.sent()[1]).toEqual([{ type: "text", text: "second" }]);
    expect(q.frame()).toContain("1 queued");
    await q.finish(q.ids[0]!);
    expect(q.sent()[2]).toEqual([{ type: "text", text: "third" }]);
    expect(q.frame()).not.toContain("queued");
    await q.finish(q.ids[0]!);
    expect(q.sent()).toHaveLength(3);
  });

  it("pauses after an interrupted turn; Enter on an empty prompt sends the next one", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("later");
    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(1);
    expect(q.frame()).toContain("paused");

    await q.submit("");
    expect(q.sent()[1]).toEqual([{ type: "text", text: "later" }]);
  });

  it("↑ on an empty prompt moves the newest queued prompt back into the input", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("edit me");
    await act(async () => {
      q.instance.stdin.write("\u001b[A");
    });
    await q.settle();
    expect(q.frame()).not.toContain("queued");
    expect(q.frame()).toContain("edit me");
    await q.finish(q.ids[0]!);
    expect(q.sent()).toHaveLength(1);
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

  it("puts a queued prompt back and pauses when sending it fails", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("will fail");
    q.failNextWith("agy went away");
    await q.finish(q.ids[0]!);
    expect(q.sent()).toHaveLength(2);
    expect(q.frame()).toContain("Failed to send queued prompt");
    expect(q.frame()).toContain("1 queued · paused");
    expect(q.frame()).toContain("› will fail");
  });

  it("queuedPromptRows counts the title, up to three prompts and an overflow row", () => {
    expect([0, 1, 3, 7].map(queuedPromptRows)).toEqual([0, 2, 4, 5]);
  });
});
