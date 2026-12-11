import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { App } from "../../src/ui/App.js";
import { QueuedPrompts, queuedPromptRows } from "../../src/ui/QueuedPrompts.js";
import { createConnectedClient, type FakeChildProcess } from "../helpers/fake-agy.js";
import { renderTty } from "../helpers/ui.js";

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
    instance = render(
      React.createElement(App, {
        store,
        client,
        workspaceRoot: "/workspace/app",
      }),
    );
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
    expect(q.frame()).toContain("2 queued · ↑ edit · Ctrl+G / Ctrl+Enter send now · Esc interrupt");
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

  it("Esc while a turn is running interrupts the model, preserves draft, shows \"Interrupting…\", and pauses queued prompts", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("queued later");
    await act(async () => {
      q.instance.stdin.write("keep this draft");
    });
    await q.settle();
    await act(async () => {
      q.instance.stdin.write("\u001b");
    });
    await q.settle();

    expect(q.server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(q.frame()).toContain("Interrupting…");
    expect(q.frame()).toContain("keep this draft");

    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(1);
    expect(q.frame()).toContain("paused");
    expect(q.frame()).toContain("keep this draft");
  });

  it("Ctrl+X while a turn is running interrupts the model immediately even when a slash dropdown is open", async () => {
    const q = await mount();
    await q.submit("first");
    await act(async () => {
      q.instance.stdin.write("/mod");
    });
    await q.settle();
    await act(async () => {
      q.instance.stdin.write("\u0018");
    });
    await q.settle();

    expect(q.server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(q.frame()).toContain("Interrupting…");
    expect(q.frame()).toContain("/mod");
  });

  it("Ctrl+Enter with a draft while a turn is running cancels the active turn and sends the draft immediately", async () => {
    const q = await mount();
    await q.submit("first");
    await act(async () => {
      q.instance.stdin.write("urgent fix");
    });
    await q.settle();
    await act(async () => {
      q.instance.stdin.write("\u001b[13;5u");
    });
    await q.settle();

    expect(q.server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(q.sent()).toHaveLength(1);

    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(2);
    expect(q.sent()[1]).toEqual([{ type: "text", text: "urgent fix" }]);
    expect(q.frame()).not.toContain("paused");
  });

  it("Ctrl+G with a draft while a turn is running cancels the active turn and sends the draft immediately", async () => {
    const q = await mount();
    await q.submit("first");
    await act(async () => {
      q.instance.stdin.write("urgent via ctrl-g");
    });
    await q.settle();
    await act(async () => {
      q.instance.stdin.write("\x07");
    });
    await q.settle();

    expect(q.server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(q.sent()).toHaveLength(1);

    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(2);
    expect(q.sent()[1]).toEqual([{ type: "text", text: "urgent via ctrl-g" }]);
    expect(q.frame()).not.toContain("paused");
  });

  it("Ctrl+Enter with empty input while a turn is running and a prompt is queued cancels the active turn and dispatches the queued head immediately", async () => {
    const q = await mount();
    await q.submit("first");
    await q.submit("queued first");
    await act(async () => {
      q.instance.stdin.write("\u001b[13;5u");
    });
    await q.settle();

    expect(q.server.notifications.some((n) => n.method === "session/cancel")).toBe(true);
    expect(q.sent()).toHaveLength(1);

    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(2);
    expect(q.sent()[1]).toEqual([{ type: "text", text: "queued first" }]);
    expect(q.frame()).not.toMatch(/\d+ queued/);
  });

  it("Ctrl+Enter does not overlap turns before cancellation settles, and manual Esc/Ctrl+X cancels any pending force-send", async () => {
    const q = await mount();
    await q.submit("first");
    await act(async () => {
      q.instance.stdin.write("urgent draft");
    });
    await q.settle();
    await act(async () => {
      q.instance.stdin.write("\u001b[13;5u");
    });
    await q.settle();

    expect(q.server.notifications.filter((n) => n.method === "session/cancel")).toHaveLength(1);
    expect(q.sent()).toHaveLength(1);

    await act(async () => {
      q.instance.stdin.write("\u001b");
    });
    await q.settle();
    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(1);

    await q.submit("second");
    await q.submit("queued target");
    await act(async () => {
      q.instance.stdin.write("\u001b[13;5u");
    });
    await q.settle();
    expect(q.sent()).toHaveLength(2);

    await act(async () => {
      q.instance.stdin.write("\u0018");
    });
    await q.settle();
    await q.finish(q.ids[0]!, "cancelled");
    expect(q.sent()).toHaveLength(2);
    expect(q.server.invariantErrors).toEqual([]);
  });
});

describe("prompt queue title", () => {
  it("shortens the queue title to whole hints on a narrow terminal", async () => {
    const prompts = [{ text: "first" }, { text: "second" }];
    for (const paused of [false, true]) {
      const tty = await renderTty(
        React.createElement(QueuedPrompts, { prompts, paused, maxRows: 4 }),
        { columns: 32 },
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      const title = tty.getLastFrame().split("\n")[0] ?? "";
      expect(title).toContain("2 queued");
      expect(title).not.toContain("…");
      await tty.unmount();
    }
  });
});
