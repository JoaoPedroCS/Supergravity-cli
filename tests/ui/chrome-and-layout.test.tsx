import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../src/ui/App.js";
import { createConnectedClient } from "../helpers/fake-agy.js";
import { renderTty, type RenderedTty } from "../helpers/ui.js";

const ROWS = 12;

describe("tight terminals (real <App /> over JSON-RPC)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function mount(rows = ROWS): Promise<RenderedTty & { sessionId: string }> {
    const { server, store, client } = createConnectedClient();
    await client.start();
    const sessionId = await client.createSession("/workspace/app");
    store.setActiveSession(sessionId);
    const tty = await renderTty(
      React.createElement(App, { store, client, workspaceRoot: "/workspace/app" }),
      { columns: 100, rows },
    );
    cleanups.push(async () => {
      await tty.unmount();
      await client.stop();
      expect(server.invariantErrors).toEqual([]);
    });
    return { ...tty, sessionId };
  }

  async function send(tty: RenderedTty, keys: string, waitMs = 120): Promise<void> {
    await act(async () => {
      tty.stdin.write(keys);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    });
  }

  function expectChromeVisible(frame: string): void {
    const lines = frame.replace(/\n$/, "").split("\n");
    expect(lines.length).toBeLessThanOrEqual(ROWS);
    expect(lines.at(-1)).toContain("Ctx:");
    expect(lines.slice(-4).some((line) => line.includes("> "))).toBe(true);
  }

  it.each([
    ["/model", "Select Model"],
    ["/effort", "Effort — Gemini 4 Neon"],
    ["/color", "Select session color"],
    ["/mode", "Select Mode"],
    ["/context", "Context Usage"],
    ["/config", "Status | Config | Usage | Stats"],
    ["/usage", "Account quota"],
  ])(
    "%s keeps the prompt and status line on screen",
    async (command, title) => {
      const tty = await mount();
      await send(tty, command, 20);
      await send(tty, "\r");
      const frame = tty.getLastFrame();
      expectChromeVisible(frame);
      expect(frame).toContain(title);
    },
  );
});
