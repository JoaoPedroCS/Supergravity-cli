import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

process.env.FORCE_COLOR = "1";
const { cleanup, render } = await import("ink-testing-library");
const { Box, Text } = await import("ink");
const { SessionLabel } = await import("../../src/ui/SessionLabel.js");
const { Header } = await import("../../src/ui/Header.js");

async function frameOf(el: React.ReactElement): Promise<string> {
  let inst!: ReturnType<typeof render>;
  await act(async () => {
    inst = render(el);
  });
  return inst.lastFrame() ?? "";
}

describe("SessionLabel", () => {
  afterEach(async () => {
    await act(async () => {
      cleanup();
    });
  });

  it("renders a padded pill for a valid color", async () => {
    const frame = await frameOf(
      <Text wrap="truncate">
        <SessionLabel text="Fix auth" color="blue" />
      </Text>,
    );
    expect(frame).toContain(" Fix auth ");
    expect(frame).toContain("\u001b[44m");
    expect(frame).toContain("\u001b[37m");
  });

  it("uses a black foreground on a cyan pill", async () => {
    const frame = await frameOf(<SessionLabel text="x" color="cyan" />);
    expect(frame).toContain("\u001b[46m");
    expect(frame).toContain("\u001b[30m");
  });

  it("renders plain text for invalid or missing color", async () => {
    for (const el of [
      <SessionLabel text="Fix auth" color="nope" />,
      <SessionLabel text="Fix auth" />,
    ]) {
      const frame = await frameOf(el);
      expect(frame).toBe("Fix auth");
      expect(frame).not.toContain("\u001b[4");
    }
  });

  it("Header compact stays on one title line with a magenta pill and no dot", async () => {
    const session = {
      sessionId: "s-1",
      cwd: "/w",
      title: "Pill Title",
      status: "idle",
      modelId: "m",
      availableModels: [],
      modeId: "d",
      availableModes: [],
      thoughtLevel: "",
      availableThoughtLevels: [],
      availableCommands: [],
      entries: [],
      activeTurn: null,
      pendingPermission: null,
      turnUsage: null,
      contextUsage: null,
    } as never;
    const inst = await frameOf(
      <Box width={40}>
        <Header session={session} accentColor="magenta" showMascot={false} compact />
      </Box>,
    );
    expect(inst).toContain("\u001b[45m");
    expect(inst).not.toContain("●");
    const lines = inst.split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("Supergravity");
    expect(lines[1]).toContain("Pill Title");
    expect(lines[1]).toContain("Idle");
    expect(lines[2]).toContain("Model:");
  });
});
