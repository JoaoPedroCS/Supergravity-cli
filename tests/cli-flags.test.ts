import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, parseCliFlags } from "../src/cli.js";

const pkg = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

function makeStdout() {
  const chunks: string[] = [];
  return {
    chunks,
    stream: {
      write: (c: string) => {
        chunks.push(String(c));
        return true;
      },
      columns: 80,
      rows: 24,
      prependListener: () => ({}) as never,
      off: () => ({}) as never,
    } as never,
  };
}

describe("cli flags", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-cli-"));
    process.exitCode = undefined;
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it("parses help and version flags", () => {
    expect(parseCliFlags(["--help"]).help).toBe(true);
    expect(parseCliFlags(["-h"]).help).toBe(true);
    expect(parseCliFlags(["--version"]).version).toBe(true);
    expect(parseCliFlags(["-v"]).version).toBe(true);
    expect(parseCliFlags([]).help).toBe(false);
    expect(parseCliFlags([]).version).toBe(false);
  });

  it("prints help without checking agy", async () => {
    const out = makeStdout();
    const check = vi.fn();
    await main(["--help"], {}, { stdout: out.stream, checkAgyAvailability: check });
    const text = out.chunks.join("");
    for (const s of ["sgy", "--isolated", "--debug", "--no-mouse", "--help", "--version"]) {
      expect(text).toContain(s);
    }
    expect(check).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it("prints version without checking agy", async () => {
    const out = makeStdout();
    const check = vi.fn();
    await main(["-v"], {}, { stdout: out.stream, checkAgyAvailability: check });
    expect(out.chunks.join("")).toContain(`sgy ${pkg.version}`);
    expect(check).not.toHaveBeenCalled();
  });

  it("logs the migration conflict warning and leaves both dirs intact", async () => {
    fs.mkdirSync(path.join(tmpDir, "anti-friction"));
    fs.mkdirSync(path.join(tmpDir, "supergravity"));
    const errors: string[] = [];
    const client = {
      start: async () => {
        throw new Error("stop here");
      },
      stop: async () => {},
    };
    await main(
      [],
      { XDG_STATE_HOME: tmpDir, SUPERGRAVITY_DEBUG: "1" },
      {
        checkAgyAvailability: async () => ({ ok: true }) as never,
        resolveWorkspaceRoot: async () => "/tmp",
        createClient: () => client as never,
        stderr: (m) => errors.push(m),
        stdout: makeStdout().stream,
      },
    );
    const logPath = errors.join("\n").match(/Supergravity debug log: (.+)/)?.[1];
    expect(logPath).toBeTruthy();
    expect(fs.readFileSync(logPath!, "utf8")).toContain("state_migration_warning");
    expect(fs.existsSync(path.join(tmpDir, "anti-friction"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "supergravity"))).toBe(true);
  });

  it("starts the quota probe before client.start resolves and checks agy and workspace in parallel", async () => {
    const events: string[] = [];
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((r) => (releaseCheck = r));
    let releaseClient!: () => void;
    const clientGate = new Promise<void>((r) => (releaseClient = r));
    const client = {
      start: async () => {
        events.push("client.start");
        await clientGate;
        events.push("client.started");
        throw new Error("stop here");
      },
      stop: async () => {},
    };
    const quota = {
      start: () => events.push("quota.start"),
      dispose: () => {},
      getState: () => ({}),
      subscribe: () => () => {},
    };
    const done = main(
      [],
      { XDG_STATE_HOME: tmpDir },
      {
        checkAgyAvailability: async () => {
          events.push("check");
          await checkGate;
          return { ok: true } as never;
        },
        resolveWorkspaceRoot: async () => {
          events.push("resolve");
          return "/tmp";
        },
        createClient: () => client as never,
        quotaManager: quota as never,
        stderr: () => {},
        stdout: makeStdout().stream,
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    // Both started before the (still pending) availability check finished.
    expect(events).toEqual(["check", "resolve"]);
    releaseCheck();
    await new Promise((r) => setTimeout(r, 20));
    // quota.start ran while client.start is still pending.
    expect(events).toEqual(["check", "resolve", "quota.start", "client.start"]);
    releaseClient();
    await done;
  });
});
