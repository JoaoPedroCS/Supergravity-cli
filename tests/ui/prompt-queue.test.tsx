import React, { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { createSessionState } from "../../src/store/session-store.js";
import { App } from "../../src/ui/App.js";
import type { SessionId } from "../../src/domain/ids.js";
import { absPath, wsRoot } from "../helpers/ids.js";
import { QueuedPrompts, queuedPromptRows } from "../../src/ui/QueuedPrompts.js";
import { createConnectedClient, type FakeChildProcess } from "../helpers/fake-agy.js";
import { SHORTCUTS } from "../../src/ui/shortcuts.js";
import { flushMicrotasks, pressEsc, renderTty, waitForFrame } from "../helpers/ui.js";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const SHIFT_UP = "\u001b[1;2A";
const SHIFT_DOWN = "\u001b[1;2B";
const ALT_Q = "\u001bq";
const FWD_DEL = "\u001b[3~";
const ESC = "\u001b";
const CTRL_C = "\u0003";
const CTRL_X = "\u0018";
const CTRL_ENTER = "\u001b[13;5u";
const prompts = (...texts: string[]) => texts.map((text) => [{ type: "text", text }]);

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
  const ids: SessionId[] = [];
  for (let i = 0; i < sessions; i += 1) ids.push(await client.createSession(absPath("/workspace/app")));
  store.setActiveSession(ids[0]!);
  let instance!: ReturnType<typeof render>;
  await act(async () => {
    instance = render(<App store={store} client={client} workspaceRoot={wsRoot("/workspace/app")} />);
  });
  const key = async (text: string) => {
    if (text === ESC) {
      await pressEsc(instance.stdin);
      return;
    }
    await act(async () => {
      instance.stdin.write(text);
    });
    await flushMicrotasks();
  };
  const submit = async (text: string) => {
    await key(text);
    await key("\r");
  };
  const finish = async (sessionId = ids[0]!, stopReason = "end_turn") => {
    const turn = open.get(sessionId);
    open.delete(sessionId);
    turn?.child.respond(turn.id, { stopReason });
    await flushMicrotasks();
  };
  const failTurn = async (sessionId = ids[0]!) => {
    const turn = open.get(sessionId);
    open.delete(sessionId);
    turn?.child.respondError(turn.id, -32603, "turn blew up");
    await flushMicrotasks();
  };
  const sent = (sessionId = ids[0]!) => server.prompts.filter((p) => p.sessionId === sessionId).map((p) => p.prompt);
  const frame = () => instance.lastFrame() ?? "";
  const waitFrame = (pattern: RegExp) => vi.waitFor(() => expect(frame()).toMatch(pattern), { interval: 5 });
  const cancels = () => server.notifications.filter((n) => n.method === "session/cancel").length;
  const history: string[] = [];
  const expectSent = (...texts: string[]) => {
    history.push(...texts);
    return vi.waitFor(() => expect(sent()).toEqual(prompts(...history)), { interval: 5 });
  };
  const expectCancels = (n: number) => vi.waitFor(() => expect(cancels()).toBe(n), { interval: 5 });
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

    for (const text of ["first", "second", "third", "fourth"]) await q.submit(text);
    await q.waitFrame(/3 queued/);
    await q.expectSent("first");
    expect(q.frame()).toContain("› second");

    await q.key(UP);
    await q.key("\r");
    await q.waitFrame(/2 queued/);
    expect(q.frame()).toMatch(/> fourth/);
    await q.key(CTRL_C);
    await vi.waitFor(() => expect(q.frame()).not.toContain("fourth"));

    await q.finish();
    await q.expectSent("second");
    await q.waitFrame(/1 queued/);

    await q.key("keep this draft");
    await q.key(ESC);
    await q.expectCancels(1);
    await q.waitFrame(/Interrupting…/);
    expect(q.frame()).toContain("keep this draft");
    await q.finish(undefined, "cancelled");
    await q.waitFrame(/1 queued · paused/);
    expect(q.frame()).toContain("keep this draft");

    await q.key(CTRL_C);
    await q.submit("");
    await q.expectSent("third");
    await vi.waitFor(() => expect(q.frame()).not.toContain("queued"));

    await q.submit("will fail");
    q.failNextWith("agy went away");
    await q.finish();
    await q.expectSent("will fail");
    await q.waitFrame(/Failed to send queued prompt/);
    expect(q.frame()).toMatch(/1 queued · paused/);
    expect(q.frame()).toContain("› will fail");
    await act(async () => {
      q.store.appendSystemMessage(q.ids[0]!, "store tick");
      q.store.flushActive();
    });
    await q.waitFrame(/store tick/);
    expect(q.frame()).toMatch(/1 queued · paused/);
    await q.submit("");
    await q.expectSent("will fail");

    await q.key("/mod");
    await q.key(CTRL_X);
    await q.expectCancels(2);
    await q.waitFrame(/Interrupting…/);
    expect(q.frame()).toContain("/mod");
    await q.key(CTRL_C);
    await q.finish(undefined, "cancelled");

    await q.submit("next");
    await q.expectSent("next");
    await q.key("urgent fix");
    await q.key(CTRL_ENTER);
    await q.expectCancels(3);
    await q.finish(undefined, "cancelled");
    await q.expectSent("urgent fix");
    expect(q.frame()).not.toContain("paused");

    await q.submit("queued head");
    await q.key(CTRL_ENTER);
    await q.expectCancels(4);
    await q.finish(undefined, "cancelled");
    await q.expectSent("queued head");
    expect(q.frame()).not.toMatch(/\d+ queued/);

    await q.key("a");
    await q.key(CTRL_ENTER);
    await q.key("b");
    await q.key(CTRL_ENTER);
    await q.finish(undefined, "cancelled");
    await q.expectSent("b");
    await q.finish();
    await q.expectSent("a");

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

    await q.submit("");
    expect(q.sent()).toEqual(prompts("first"));
    expect(q.frame()).toMatch(/1 queued/);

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

    await q.finish();
    await q.submit("direct");
    await q.expectSent("direct");
    await q.submit("behind error");
    await q.failTurn();
    await vi.waitFor(() => expect(q.store.getSession(q.ids[0]!)?.status).toBe("error"));
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("first", "queued one", "direct"));
    await q.key(CTRL_C);
    await q.submit("");
    await q.expectSent("behind error");
  });

  it("drains a background session's queue when its own turn ends, without blocking other sessions", async () => {
    const q = await mount(2);
    const [a, b] = q.ids as [SessionId, SessionId];
    await q.submit("first");
    await q.submit("queued for a");
    await act(async () => {
      q.store.setActiveSession(b);
    });
    await q.submit("b runs in parallel");
    expect(q.sent(b)).toHaveLength(1);

    await q.finish(a);
    await vi.waitFor(() => expect(q.sent(a)[1]).toEqual([{ type: "text", text: "queued for a" }]), { interval: 5 });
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
    expect([0, 1, 3, 7].map((n) => queuedPromptRows(n))).toEqual([0, 2, 4, 5]);
    expect(queuedPromptRows(2, { focused: true })).toBe(4);
    expect(queuedPromptRows(5, { focused: true })).toBe(6);
  });

  it("preserves single-item ↑ direct recall while Alt+Q and multi-item ↑ focus QueuedPrompts for CRUD, reorder, pause, force-send, clear, and safe Esc", async () => {
    const q = await mount();
    await q.submit("running");
    await q.expectSent("running");

    // Single-item ↑ pops directly into the composer without entering queue focus
    await q.submit("solo");
    await q.waitFrame(/1 queued/);
    await q.key(UP);
    await q.waitFrame(/> solo/);
    expect(q.frame()).not.toContain("1 queued");
    await q.key(CTRL_C);

    // Single-item Alt+Q enters queue focus, Esc returns to prompt without cancelling turn
    await q.submit("only-one");
    await q.waitFrame(/1 queued/);
    await q.key(ALT_Q);
    await q.waitFrame(/▎ › only-one/);
    await q.key(ESC);
    await q.waitFrame(/› only-one/);
    expect(q.frame()).not.toContain("▎ › only-one");
    await q.expectCancels(0);

    // Multi-item ↑ focuses newest item; reorder, delete, pause/resume, force-send, and clear
    await q.submit("two");
    await q.submit("three");
    await q.waitFrame(/3 queued/);
    await q.key(UP);
    await q.waitFrame(/▎ › three/);

    // Reorder: Shift+↑ moves "three" above "two", Shift+↓ moves it back, Shift+↑ twice puts it first
    await q.key(SHIFT_UP);
    await q.waitFrame(/› only-one[\s\S]*▎ › three[\s\S]*› two/);
    await q.key(SHIFT_DOWN);
    await q.waitFrame(/› only-one[\s\S]*› two[\s\S]*▎ › three/);
    await q.key(SHIFT_UP);
    await q.key(SHIFT_UP);
    await q.waitFrame(/▎ › three[\s\S]*› only-one[\s\S]*› two/);

    // Delete middle item ("only-one") with ↓ then d
    await q.key(DOWN);
    await q.waitFrame(/▎ › only-one/);
    await q.key("d");
    await q.waitFrame(/2 queued/);
    expect(q.frame()).not.toContain("only-one");

    // Toggle pause with p while busy, finish turn -> stays paused, then p unpauses and drains "three"
    await q.key("p");
    await q.waitFrame(/2 queued · paused/);
    await q.finish();
    expect(q.sent()).toEqual(prompts("running"));
    await q.key("p");
    await q.expectSent("three");
    await q.waitFrame(/1 queued/);
    await q.key(ESC);

    // Add two more, focus with ↑, navigate to middle ("beta"), Ctrl+Enter force-sends "beta" preserving "two" and "gamma"
    await q.submit("beta");
    await q.submit("gamma");
    await q.waitFrame(/3 queued/);
    await q.key(UP);
    await q.key(UP);
    await q.waitFrame(/▎ › beta/);
    await q.key(CTRL_ENTER);
    await q.expectCancels(1);
    await q.finish(undefined, "cancelled");
    await q.expectSent("beta");
    await q.waitFrame(/2 queued/);
    expect(q.frame()).toContain("› two");
    expect(q.frame()).toContain("› gamma");

    // Delete via Forward Delete and edit via 'e' without leaking 'e' into the composer
    await q.key(UP);
    await q.waitFrame(/▎ › gamma/);
    await q.key(FWD_DEL);
    await q.waitFrame(/1 queued/);
    await q.key(ALT_Q);
    await q.waitFrame(/▎ › two/);
    await q.key("e");
    await q.waitFrame(/> two/);
    expect(q.frame()).not.toContain("> twoe");
    await q.key(CTRL_C);

    // Clear with 'c' clears pending force-send and queue; late cancellation never sends cleared item
    await q.submit("keep-out-1");
    await q.submit("keep-out-2");
    await q.waitFrame(/2 queued/);
    await q.key(UP);
    await q.waitFrame(/▎ › keep-out-2/);
    await q.key("c");
    await vi.waitFor(() => expect(q.frame()).not.toContain("queued"));
    await q.finish();
    expect(q.sent()).toEqual(prompts("running", "three", "beta"));
  });

  it("keeps a pause requested while a force-send waits for cancellation", async () => {
    const q = await mount();
    await q.submit("running");
    await q.expectSent("running");
    await q.submit("remaining");
    await q.submit("forced");
    await q.waitFrame(/2 queued/);
    await q.key(UP);
    await q.key(CTRL_ENTER);
    await q.expectCancels(1);
    await q.key(ALT_Q);
    await q.key("p");
    await q.waitFrame(/1 queued · paused/);
    await q.finish(undefined, "cancelled");
    await q.expectSent("forced");
    await q.finish();
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("running", "forced"));
  });

  it("revalidates selected item across background drain and clears pending force-send without resurrecting on late failure", async () => {
    const q = await mount(2);
    const [a, b] = q.ids as [SessionId, SessionId];
    await q.submit("run-a");
    await q.expectSent("run-a");
    await q.submit("q1");
    await q.submit("q2");
    await q.submit("q3");
    await q.waitFrame(/3 queued/);

    // Focus newest ("q3"), then background turn finishes and drains "q1" -> "q3" stays selected
    await q.key(UP);
    await q.waitFrame(/▎ › q3/);
    await q.finish(a);
    await q.expectSent("q1");
    await q.waitFrame(/2 queued/);
    expect(q.frame()).toContain("▎ › q3");

    // Switching sessions releases queue focus cleanly
    await act(async () => {
      q.store.setActiveSession(b);
    });
    await act(async () => {
      q.store.setActiveSession(a);
    });
    expect(q.frame()).not.toContain("▎ › q3");

    // Force-send while send fails after clear: cleared queue never resurrects the failed item
    let rejectHeld!: (err: Error) => void;
    const sendSpy = vi.spyOn(q.client, "sendPrompt").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectHeld = reject;
        }),
    );
    await q.key(UP);
    await q.waitFrame(/▎ › q3/);
    await q.key(CTRL_ENTER);
    await q.finish(a, "cancelled");
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
    await q.key(ALT_Q);
    await q.key("c");
    await vi.waitFor(() => expect(q.frame()).not.toContain("queued"));
    await act(async () => {
      rejectHeld(new Error("late failure after clear"));
    });
    await flushMicrotasks();
    expect(q.frame()).not.toContain("q3");
    expect(q.frame()).not.toMatch(/\d+ queued/);
    sendSpy.mockRestore();
  });

  it("revalidates queued and forced skills against live advertised commands and keeps rejected entries recoverable", async () => {
    const q = await mount();
    const sessionId = q.ids[0]!;
    const setCommands = (availableCommands: Array<{ name: string; description: string }>) =>
      act(async () => {
        q.server.children[0]!.notify("session/update", {
          sessionId,
          update: { sessionUpdate: "available_commands_update", availableCommands },
        });
      });

    await setCommands([{ name: "deslop", description: "Clean up code" }]);
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.availableCommands).toHaveLength(1));

    await q.submit("first");
    await q.expectSent("first");

    await q.submit("$deslop");
    await q.waitFrame(/1 queued/);

    await setCommands([]);
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.availableCommands).toHaveLength(0));

    // Force-sending a revoked command while a turn is running must reject before cancelling or removing the item.
    await q.key(ALT_Q);
    await q.waitFrame(/▎ › \/deslop/);
    await q.key(CTRL_ENTER);
    await flushMicrotasks();
    await q.expectCancels(0);
    await q.waitFrame(/no longer available/);
    expect(q.frame()).toContain("1 queued");
    expect(q.sent()).toEqual(prompts("first"));

    await q.key(CTRL_ENTER);
    await flushMicrotasks();
    await q.expectCancels(0);
    expect(q.frame()).toContain("1 queued");

    await q.finish();
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("first"));

    await q.key(ALT_Q);
    await q.waitFrame(/▎ › \/deslop/);
    await q.key(CTRL_ENTER);
    await flushMicrotasks();
    await q.expectCancels(0);
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("first"));

    await q.key(UP);
    await q.waitFrame(/> \/deslop/);
    expect(q.frame()).not.toMatch(/\d+ queued/);

    // Revoking a skill while cancellation is in flight is still caught at dispatch time.
    await q.key(CTRL_C);
    await setCommands([{ name: "deslop", description: "Clean up code" }]);
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.availableCommands).toHaveLength(1));
    await q.submit("second");
    await q.expectSent("second");
    await q.submit("$deslop");
    await q.waitFrame(/1 queued/);
    await q.key(ALT_Q);
    await q.waitFrame(/▎ › \/deslop/);
    await q.key(CTRL_ENTER);
    await q.expectCancels(1);
    await setCommands([]);
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.availableCommands).toHaveLength(0));
    await q.finish(sessionId, "cancelled");
    await q.waitFrame(/1 queued · paused/);
    expect(q.sent()).toEqual(prompts("first", "second"));
  });

  it("prunes paused queues, pending force-sends, and in-flight generations when a session closes before reopening with the same ID", async () => {
    const q = await mount(2);
    const [a, b] = q.ids as [SessionId, SessionId];
    const reopen = async (id: SessionId) => {
      await act(async () => {
        q.store.upsertSession(createSessionState(id, absPath("/workspace/app")));
        q.store.setActiveSession(id);
      });
      await flushMicrotasks();
    };

    // Pause a queued prompt in session a, close a, and reopen the same ID -> paused entry must be gone
    await q.submit("run-a");
    await q.expectSent("run-a");
    await q.submit("paused-entry");
    await q.waitFrame(/1 queued/);
    await q.key(ALT_Q);
    await q.key("p");
    await q.waitFrame(/1 queued · paused/);
    await q.finish(a);

    await act(async () => {
      q.store.removeSession(a);
    });
    await vi.waitFor(() => expect(q.store.getActiveSessionId()).toBe(b));
    await reopen(a);
    expect(q.frame()).not.toContain("paused-entry");
    expect(q.frame()).not.toMatch(/\d+ queued/);

    // Close while a queued send is in flight, reopen same ID, then settle the old send as failed -> must not resurrect
    await q.submit("run-a2");
    await q.expectSent("run-a2");
    await q.submit("stale-in-flight");
    await q.waitFrame(/1 queued/);
    let rejectStale!: (err: Error) => void;
    const sendSpy = vi.spyOn(q.client, "sendPrompt").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectStale = reject;
        }),
    );
    await q.finish(a);
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));

    await act(async () => {
      q.store.removeSession(a);
    });
    await vi.waitFor(() => expect(q.store.getActiveSessionId()).toBe(b));
    await reopen(a);

    // A new flight on the reopened session must not be disrupted when the closed session's stale flight rejects.
    await q.submit("run-a3");
    await q.expectSent("run-a3");
    await q.submit("fresh-after-reopen");
    await q.waitFrame(/1 queued/);
    let resolveReopened!: () => void;
    sendSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveReopened = resolve;
        }),
    );
    await q.finish(a);
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(3));

    await act(async () => {
      rejectStale(new Error("closed session failed"));
    });
    await flushMicrotasks();
    expect(q.frame()).not.toContain("stale-in-flight");
    expect(q.frame()).not.toMatch(/\d+ queued/);

    await act(async () => {
      resolveReopened();
    });
    await flushMicrotasks();
    expect(q.frame()).not.toContain("stale-in-flight");
    expect(q.frame()).not.toMatch(/\d+ queued/);
    sendSpy.mockRestore();
  });
  it("ignores bracketed paste while queue is focused so destructive actions never fire", async () => {
    const q = await mount();
    await q.submit("running");
    await q.expectSent("running");
    await q.submit("q1");
    await q.submit("q2");
    await q.waitFrame(/2 queued/);

    await q.key(ALT_Q);
    await q.waitFrame(/▎ › q2/);

    for (const pasted of ["d", "c", "e", "p", "dc"]) {
      await q.key(`\u001b[200~${pasted}\u001b[201~`);
      await flushMicrotasks();
    }
    await q.key("\u001b[200~");
    await q.key("\u001b[27;5;13~");
    await q.key("\u001b[201~");
    await q.key("\u001b[20");
    await q.key("0~\u001b[27;5;13~\u001b[20");
    await q.key("1~");
    await flushMicrotasks();
    await q.expectCancels(0);
    expect(q.frame()).toContain("2 queued");
    expect(q.frame()).toContain("▎ › q2");
    expect(q.frame()).toContain("q1");
    expect(q.frame()).not.toContain("paused");

    // Two Kitty 'p' presses in one chunk must toggle pause twice and leave the queue unpaused
    await q.key("\u001b[112u\u001b[112u");
    await flushMicrotasks();
    expect(q.frame()).toContain("2 queued");
    expect(q.frame()).not.toContain("paused");

    // Kitty Super, Hyper, and repeat events on e/d/p/c must be ignored while focused
    for (const seq of [
      "\u001b[101;1:2u",
      "\u001b[101;9u",
      "\u001b[101;17u",
      "\u001b[100;1:2u",
      "\u001b[100;9u",
      "\u001b[100;17u",
      "\u001b[112;1:2u",
      "\u001b[112;9u",
      "\u001b[112;17u",
      "\u001b[99;1:2u",
      "\u001b[99;9u",
      "\u001b[99;17u",
    ]) {
      await q.key(seq);
    }
    await flushMicrotasks();
    expect(q.frame()).toContain("2 queued");
    expect(q.frame()).toContain("▎ › q2");
    expect(q.frame()).toContain("q1");
    expect(q.frame()).not.toContain("paused");
  });
  it("preserves pasted literal $ text across queue recall, queue edit, and failed-send restoration", async () => {
    const q = await mount();
    const sessionId = q.ids[0]!;
    await act(async () => {
      q.server.children[0]!.notify("session/update", {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "deslop", description: "Clean up code" }],
        },
      });
    });
    await vi.waitFor(() => expect(q.store.getSession(sessionId)?.availableCommands).toHaveLength(1));

    // 1. Failed send restoration preserves literalInput
    const failOnce = vi.spyOn(q.client, "sendPrompt").mockRejectedValueOnce(new Error("offline"));
    await q.key("\u001b[200~$deslop\u001b[201~");
    await q.waitFrame(/> \$deslop/);
    await q.key("\r");
    await vi.waitFor(() => expect(failOnce).toHaveBeenCalledTimes(1));
    await q.waitFrame(/> \$deslop/);
    expect(q.frame()).not.toContain("Clean up code");
    failOnce.mockRestore();
    await q.key("\r");
    await q.expectSent("$deslop");

    // 2. Queueing while busy then recalling with ↑ preserves literalInput
    await q.key("\u001b[200~$deslop\u001b[201~");
    await q.waitFrame(/> \$deslop/);
    await q.key("\r");
    await q.waitFrame(/1 queued/);
    await q.key(UP);
    await q.waitFrame(/> \$deslop/);
    expect(q.frame()).not.toContain("Clean up code");

    // 3. Re-queueing + second item -> queue focus -> 'e' edit preserves literalInput
    await q.key("\r");
    await q.waitFrame(/1 queued/);
    await q.submit("second");
    await q.waitFrame(/2 queued/);
    await q.key(ALT_Q);
    await q.waitFrame(/▎ › second/);
    await q.key(UP);
    await q.waitFrame(/▎ › \$deslop/);
    await q.key("e");
    await q.waitFrame(/> \$deslop/);
    expect(q.frame()).not.toContain("Clean up code");

    await q.finish();
    await q.expectSent("second");
    await q.finish();
    await q.key("\r");
    await q.expectSent("$deslop");
  });

  it("releases queue focus when terminal shrinks so invisible queue actions never delete prompts", async () => {
    const open = new Map<string, { id: number | string; child: FakeChildProcess }>();
    const { server, store, client } = createConnectedClient({
      onSessionPrompt: (msg, child) => {
        open.set(String(msg.params?.sessionId), { id: msg.id!, child });
      },
    });
    await client.start();
    const id = await client.createSession(absPath("/workspace/app"));
    store.setActiveSession(id);
    const tty = await renderTty(<App store={store} client={client} workspaceRoot={wsRoot("/workspace/app")} />, {
      columns: 90,
      rows: 24,
    });
    try {
      await waitForFrame(tty.getLastFrame, (f) => f.includes("> "));
      for (const text of ["running", "q1", "q2"]) {
        await act(async () => {
          tty.stdin.write(text);
        });
        await act(async () => {
          tty.stdin.write("\r");
        });
      }
      await waitForFrame(tty.getLastFrame, (f) => f.includes("2 queued"));
      await act(async () => {
        tty.stdin.write(ALT_Q);
      });
      await waitForFrame(tty.getLastFrame, (f) => f.includes("▎ › q2"));

      await tty.resize(90, 8);
      await waitForFrame(tty.getLastFrame, (f) => !f.includes("2 queued"));
      await act(async () => {
        tty.stdin.write("d");
      });
      await flushMicrotasks();

      await tty.resize(90, 24);
      const restored = await waitForFrame(tty.getLastFrame, (f) => f.includes("2 queued"));
      expect(restored).toContain("q1");
      expect(restored).toContain("q2");
      expect(restored).toContain("> d");
      expect(restored).not.toContain("▎ › q2");

      // Re-shrinking and pressing Alt+Q must not focus an invisible queue either
      await act(async () => {
        tty.stdin.write("\u0015");
      });
      await waitForFrame(tty.getLastFrame, (f) => !f.includes("> d"));
      await tty.resize(90, 8);
      await waitForFrame(tty.getLastFrame, (f) => !f.includes("2 queued"));
      await act(async () => {
        tty.stdin.write(ALT_Q);
      });
      await act(async () => {
        tty.stdin.write("c");
      });
      await flushMicrotasks();
      await tty.resize(90, 24);
      const afterClearAttempt = await waitForFrame(tty.getLastFrame, (f) => f.includes("2 queued"));
      expect(afterClearAttempt).toContain("q1");
      expect(afterClearAttempt).toContain("q2");
      expect(afterClearAttempt).toContain("> c");
      expect(server.invariantErrors).toEqual([]);
    } finally {
      await tty.unmount();
      await client.stop();
    }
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
      const frame = await waitForFrame(tty.getLastFrame, (f) => f.includes("2 queued"));
      const title = frame.split("\n")[0] ?? "";
      expect(title).toContain("2 queued");
      expect(title).not.toContain("…");
      await tty.unmount();
    }
  });

  it.each<["delete" | "edit" | "force-send" | "force-send-xterm", string]>([
    ["delete", "d"],
    ["edit", "e"],
    ["force-send", CTRL_ENTER],
    ["force-send-xterm", "\u001b[27;5;13~"],
  ])("rejects %s when the selected item drained before rerender and refreshes selection", async (kind, keySeq) => {
    const itemA = { id: 1, text: "first" };
    const itemB = { id: 2, text: "second" };
    let liveQueue = [itemA, itemB];
    const onRemove = vi.fn();
    const onEdit = vi.fn();
    const onForceSend = vi.fn();
    const tty = await renderTty(
      React.createElement(QueuedPrompts, {
        prompts: [itemA, itemB],
        paused: false,
        maxRows: 6,
        focused: true,
        readCanHandleInput: () => true,
        readLiveQueue: () => liveQueue,
        onRemove,
        onEdit,
        onForceSend,
      }),
      { columns: 80 },
    );
    try {
      await waitForFrame(tty.getLastFrame, (f) => f.includes("▎ › second"));
      await act(async () => {
        tty.stdin.write(UP);
      });
      await waitForFrame(tty.getLastFrame, (f) => f.includes("▎ › first"));

      // Drain itemA from the live queue before React rerenders prompts
      liveQueue = [itemB];
      await act(async () => {
        tty.stdin.write(keySeq);
      });
      await flushMicrotasks();
      expect(onRemove).not.toHaveBeenCalled();
      expect(onEdit).not.toHaveBeenCalled();
      expect(onForceSend).not.toHaveBeenCalled();

      // Now selection has refreshed to itemB, so a second press intentionally acts on itemB
      await act(async () => {
        tty.stdin.write(keySeq);
      });
      await flushMicrotasks();
      if (kind === "delete") expect(onRemove).toHaveBeenCalledWith(0, itemB);
      else if (kind === "edit") expect(onEdit).toHaveBeenCalledWith(0, itemB);
      else expect(onForceSend).toHaveBeenCalledWith(0, itemB);
    } finally {
      await tty.unmount();
    }
  });
});
