import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDebugLogger,
  debugLogDirectory,
  isDebugEnabled,
  redactDebugPayload,
} from "../../src/acp/debug-log.js";

describe("debug-log", () => {
  it("is disabled by default and writes nothing", () => {
    expect(isDebugEnabled([], {})).toBe(false);
    const target = path.join(os.tmpdir(), `af-noop-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: false, filePath: target });
    logger.log("out", { method: "initialize" });
    logger.close();
    expect(fs.existsSync(target)).toBe(false);
    expect(logger.filePath).toBeNull();
  });

  it("enables via --debug or ANTI_FRICTION_DEBUG=1 and creates file with 0600 permissions", () => {
    expect(isDebugEnabled(["--debug"], {})).toBe(true);
    expect(isDebugEnabled([], { ANTI_FRICTION_DEBUG: "1" })).toBe(true);
    expect(isDebugEnabled([], { SUPERGRAVITY_DEBUG: "1" })).toBe(true);
    expect(isDebugEnabled([], {})).toBe(false);
    const target = path.join(os.tmpdir(), `af-debug-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    logger.log("in", { jsonrpc: "2.0", id: 1 });
    logger.close();
    const stat = fs.statSync(target);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(target, "utf8")).toContain('"direction":"in"');
    fs.unlinkSync(target);
  });

  it("defaults to the XDG state directory, creates the file 0600, and ignores log after close", () => {
    const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "af-state-"));
    try {
      const logger = createDebugLogger({ enabled: true, env: { XDG_STATE_HOME: stateHome } });
      const generatedPath = logger.filePath!;
      expect(path.dirname(generatedPath)).toBe(path.join(stateHome, "supergravity"));
      expect(fs.statSync(path.dirname(generatedPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(generatedPath).mode & 0o777).toBe(0o600);
      logger.log("out", { method: "session/new" });
      logger.close();
      logger.close();
      logger.log("in", { ignored: true });
      const lines = fs.readFileSync(generatedPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
    } finally {
      fs.rmSync(stateHome, { recursive: true, force: true });
    }
  });

  it("falls back to ~/.local/state/supergravity without XDG_STATE_HOME", () => {
    expect(debugLogDirectory({ HOME: "/home/someone" })).toBe(
      "/home/someone/.local/state/supergravity",
    );
    expect(debugLogDirectory({ HOME: "/home/someone", XDG_STATE_HOME: "relative" })).toBe(
      "/home/someone/.local/state/supergravity",
    );
  });

  it("refuses to reuse an existing file or symlink at the log path (O_EXCL)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-excl-"));
    try {
      const existing = path.join(dir, "existing.jsonl");
      fs.writeFileSync(existing, "", { mode: 0o644 });
      expect(() => createDebugLogger({ enabled: true, filePath: existing })).toThrow(/EEXIST/);
      expect(fs.statSync(existing).mode & 0o777).toBe(0o644);

      const link = path.join(dir, "link.jsonl");
      fs.symlinkSync(path.join(dir, "target"), link);
      expect(() => createDebugLogger({ enabled: true, filePath: link })).toThrow(/EEXIST/);
      expect(fs.existsSync(path.join(dir, "target"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("elides base64 image data in logged payloads without mutating the input", () => {
    const target = path.join(os.tmpdir(), `af-redact-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    const data = "AAAA".repeat(1000);
    const payload = { prompt: [{ type: "image", mimeType: "image/png", data }] };
    logger.log("out", payload);
    logger.close();
    const written = fs.readFileSync(target, "utf8");
    fs.unlinkSync(target);
    expect(written).toContain("[4000 chars base64 omitted]");
    expect(written).not.toContain(data);
    expect(payload.prompt[0]!.data).toBe(data);
    expect(redactDebugPayload(payload)).toEqual({
      prompt: [{ type: "image", mimeType: "image/png", data: "[4000 chars base64 omitted]" }],
    });
    expect(redactDebugPayload(undefined)).toBeUndefined();
  });
});
