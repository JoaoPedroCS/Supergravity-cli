import React, { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { SessionStore, createSessionState } from "../../src/store/session-store.js";
import { useAgentsDraft } from "../../src/ui/app/use-agents-draft.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("useAgentsDraft", () => {
  it("keeps the defaults warning after closeOverlay clears the banner", async () => {
    const store = new SessionStore();
    const client = {
      createSession: vi.fn(async () => {
        store.upsertSession(createSessionState("s1", "/ws"));
        return "s1";
      }),
      setModel: vi.fn(),
      setConfigOption: vi.fn(),
      sendPrompt: vi.fn(async () => {}),
    };
    let banner: string | null = null;
    const closeOverlay = vi.fn(() => {
      banner = null;
    });
    const onError = (message: string) => {
      banner = message;
    };
    let submit!: (text: string) => Promise<void>;
    function Harness() {
      submit = useAgentsDraft({
        client: client as never,
        store,
        workspaceRoot: "/ws",
        defaults: { modelId: "missing-model" },
        closeOverlay,
        onError,
        restorePrompt: vi.fn(),
      }).submit;
      return null;
    }
    await act(async () => {
      render(React.createElement(Harness));
    });
    await act(async () => {
      await submit("hello");
    });
    expect(closeOverlay).toHaveBeenCalled();
    expect(banner).toMatch(/Default model missing-model isn't available/);
    expect(client.sendPrompt).toHaveBeenCalledWith("s1", "hello");
    cleanup();
  });
});
