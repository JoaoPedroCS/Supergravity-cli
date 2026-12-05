import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDebugLogger, isDebugEnabled } from "../../src/acp/debug-log.js";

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
    const target = path.join(os.tmpdir(), `af-debug-${Date.now()}.jsonl`);
    const logger = createDebugLogger({ enabled: true, filePath: target });
    logger.log("in", { jsonrpc: "2.0", id: 1 });
    logger.close();
    const stat = fs.statSync(target);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(target, "utf8")).toContain('"direction":"in"');
    fs.unlinkSync(target);
  });

  it("supports default filePath, enforces 0600 on existing files, and ignores log after close", () => {
    const logger = createDebugLogger({ enabled: true });
    expect(logger.filePath).toBeTruthy();
    const generatedPath = logger.filePath!;
    try {
      const stat = fs.statSync(generatedPath);
      expect(stat.mode & 0o777).toBe(0o600);
      logger.log("out", { method: "session/new" });
      logger.close();
      logger.close();
      logger.log("in", { ignored: true });
      const lines = fs.readFileSync(generatedPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
    } finally {
      fs.rmSync(generatedPath, { force: true });
    }
  });
});
