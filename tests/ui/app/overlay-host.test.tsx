import React, { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "ink-testing-library";
import { OverlayHost } from "../../../src/ui/app/OverlayHost.js";
import type { Overlay } from "../../../src/ui/app/overlay.js";
import { SessionStore } from "../../../src/store/session-store.js";
import type { SessionState } from "../../../src/types/acp.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const session: SessionState = {
  sessionId: "s-1",
  cwd: "/w",
  title: "Main",
  status: "idle",
  modelId: "gemini-2.5-pro",
  availableModels: [
    { modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
    { modelId: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
  ],
  modeId: "default",
  availableModes: [{ id: "default", name: "Default" }],
  thoughtLevel: "medium",
  availableThoughtLevels: [{ value: "medium", name: "Medium" }],
  availableCommands: [],
  entries: [],
  activeTurn: null,
  pendingPermission: null,
  turnUsage: null,
  contextUsage: { used: 300_000, size: 1_048_576 },
};

let setOverlayFromOutside!: (o: Overlay) => void;

function Harness(): React.JSX.Element {
  const [overlay, setOverlay] = useState<Overlay>({ kind: "context" });
  setOverlayFromOutside = setOverlay;
  const noop = vi.fn();
  return (
    <OverlayHost
      overlay={overlay}
      session={session}
      store={new SessionStore()}
      client={{} as never}
      workspaceRoot="/w"
      columns={100}
      sessionsRows={30}
      mascotState="idle"
      overlayBudgetRows={20}
      hasMessages={false}
      localConfig={{ quotaEnabled: true, stickyHeader: true }}
      localMeta={{}}
      accentColor={undefined}
      launchAutoCompact={null}
      quotaState={null}
      statsTurns={[]}
      handlers={{
        onClose: noop,
        onSelectModelAndEffort: noop,
        onSelectConfig: noop,
        onSelectColor: noop,
        onSelectEffort: noop,
        onToggleQuota: noop,
        onRefreshQuota: noop,
        onChangeDefaultEffort: noop,
        onChangeStickyHeader: noop,
        onChangeAutoCompactOverride: noop,
        onError: noop,
      }}
    />
  );
}

describe("OverlayHost exclusion", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("replacing the open /context overlay with the model picker renders only ModelPicker", async () => {
    let instance!: ReturnType<typeof render>;
    await act(async () => {
      instance = render(<Harness />, { columns: 100, rows: 35 });
    });
    expect(instance.lastFrame() ?? "").toContain("Context Usage —");
    await act(async () => {
      setOverlayFromOutside({ kind: "picker", picker: "model" });
    });
    const frame = instance.lastFrame() ?? "";
    expect(frame).not.toContain("Context Usage —");
    expect(frame).toContain("Gemini 2.5 Flash");
  });
});
