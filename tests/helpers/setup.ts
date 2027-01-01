import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { defaultSessionDiagnostics } from "../../src/store/session-invariants.js";

let activeRejectionReporter: ((reason: unknown) => void) | null = null;

process.on("unhandledRejection", (reason) => {
  activeRejectionReporter?.(reason);
});

beforeEach(({ expect }) => {
  defaultSessionDiagnostics.onInvariantViolation = (message) => {
    expect.soft(message, "Session invariant violation").toBeUndefined();
  };
  activeRejectionReporter = (reason) => {
    expect.soft(reason, "Unhandled promise rejection").toBeUndefined();
  };
});

afterEach(() => {
  activeRejectionReporter = null;
});

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;

delete process.env.NO_COLOR;
if (process.env.FORCE_COLOR === "0") delete process.env.FORCE_COLOR;
if (process.env.TERM === "dumb") delete process.env.TERM;

// On Windows, agy is resolved from absolute PATH folders before any (injected) spawn runs, and a
// miss fails. Tests that inject a spawn function must not depend on an installed agy, so put a
// placeholder agy.exe first on PATH. It is never executed: the injected spawn ignores the path.
if (process.platform === "win32") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-agy-placeholder-"));
  fs.writeFileSync(path.join(dir, "agy.exe"), "");
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "Path";
  process.env[key] = `${dir};${process.env[key] ?? ""}`;
}
