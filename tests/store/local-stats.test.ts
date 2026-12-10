import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, test, vi } from "vitest";
import {
  MIN_TURNS_FOR_EFFORT_MULTIPLIER,
  computeEffortMultiplier,
  createLocalStatsStore,
  loadLocalStats,
  appendLocalStat,
  toTurnStatRecord,
  summarizeStats,
  type TurnStatRecord,
  formatLocalDateKey,
} from "../../src/store/local-stats.js";
import { type TurnCompletedEvent } from "../../src/store/session-store.js";
import { buildHeatmapGrid, intensityGlyph } from "../../src/ui/settings/heatmap.js";

// ---- local-stats ----
function makeRecord(overrides: Partial<TurnStatRecord> = {}): TurnStatRecord {
  return {
    ts: new Date(2026, 11, 7, 12, 0, 0, 0).getTime(),
    sessionId: "sess-1",
    modelId: "gemini-4-neon",
    effort: "medium",
    inputTokens: 100,
    outputTokens: 200,
    cachedReadTokens: 20,
    cachedWriteTokens: 0,
    thoughtTokens: 50,
    totalTokens: 350,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<TurnCompletedEvent> = {}): TurnCompletedEvent {
  return {
    ts: new Date(2026, 11, 7, 12, 0, 0, 0).getTime(),
    sessionId: "sess-1",
    modelId: "gemini-4-neon",
    effort: "medium",
    usage: { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 350 },
    ...overrides,
  };
}

function localDayTs(year: number, monthIndex: number, day: number, hour = 12): number {
  return new Date(year, monthIndex, day, hour, 0, 0, 0).getTime();
}

describe("local-stats", () => {
  const roots: string[] = [];
  const mk = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "sg-stats-"));
    roots.push(d);
    return d;
  };
  afterEach(() => {
    vi.restoreAllMocks();
    for (const r of roots.splice(0)) {
      fs.rmSync(r, { recursive: true, force: true });
    }
  });

  it("returns [] without throwing when stats.jsonl is missing, empty, or has only invalid lines", () => {
    const dir = mk();
    const filePath = path.join(dir, "stats.jsonl");

    expect(loadLocalStats(filePath)).toEqual([]);

    for (const raw of ["", "{not json\n", "null\n42\n{}\n", "\n\n"]) {
      fs.writeFileSync(filePath, raw);
      expect(loadLocalStats(filePath)).toEqual([]);
    }

    const valid = makeRecord({ ts: 1700000000000, sessionId: "s-valid" });
    const lines = [
      "null",
      '"bad"',
      JSON.stringify({ ts: "nope", sessionId: "s1", modelId: "m1", effort: "low", totalTokens: 10 }),
      JSON.stringify({ ts: 1700000000001, sessionId: "", modelId: "m1", effort: "low", totalTokens: 10 }),
      JSON.stringify({ ts: 1700000000002, sessionId: "s2", modelId: "m1", effort: "low", totalTokens: -5 }),
      JSON.stringify({ ts: 1700000000003, sessionId: "s3", modelId: "m1", effort: "low" }),
      JSON.stringify(valid),
    ];
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`);

    expect(loadLocalStats(filePath)).toEqual([valid]);
  });

  it("skips a truncated last line and loads the valid lines only", () => {
    const filePath = path.join(mk(), "stats.jsonl");
    const a = makeRecord({ ts: 1, sessionId: "a" });
    const b = makeRecord({ ts: 2, sessionId: "b" });
    fs.writeFileSync(filePath, `${JSON.stringify(a)}\n${JSON.stringify(b)}\n{"ts":1,`);
    expect(loadLocalStats(filePath)).toEqual([a, b]);
  });

  it("appendLocalStat appends one line with 0o700 dir and 0o600 file permissions", () => {
    const dir = path.join(mk(), "nested", "supergravity");
    const filePath = path.join(dir, "stats.jsonl");
    const a = makeRecord({ ts: 1 });
    const b = makeRecord({ ts: 2 });

    appendLocalStat(a, filePath);
    appendLocalStat(b, filePath);

    if (process.platform !== "win32") {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }
    expect(fs.readdirSync(dir)).toEqual(["stats.jsonl"]);
    expect(fs.readFileSync(filePath, "utf8").split("\n")).toHaveLength(3);
    expect(loadLocalStats(filePath)).toEqual([a, b]);
  });

  it("imports a legacy stats.json once, writes stats.jsonl 0o600, and leaves stats.json byte-identical", () => {
    const dir = mk();
    const legacyPath = path.join(dir, "stats.json");
    const filePath = path.join(dir, "stats.jsonl");
    const legacyBytes = `${JSON.stringify([makeRecord({ ts: 1 }), makeRecord({ ts: 2 })])}\n`;
    fs.writeFileSync(legacyPath, legacyBytes);

    expect(loadLocalStats(filePath)).toHaveLength(2);
    if (process.platform !== "win32") {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyBytes);

    // Second load reads the jsonl; new turns do not resurrect or modify the legacy file.
    appendLocalStat(makeRecord({ ts: 3 }), filePath);
    expect(loadLocalStats(filePath)).toHaveLength(3);
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyBytes);
  });

  it("appends on a fresh line after a crash-truncated last line", () => {
    const dir = mk();
    const filePath = path.join(dir, "stats.jsonl");
    fs.writeFileSync(filePath, '{"ts":1,');
    const store = createLocalStatsStore(filePath);
    store.recordTurn(makeEvent({ ts: 5000, sessionId: "s-new" }));
    store.flushSync();
    expect(loadLocalStats(filePath).map((r) => r.sessionId)).toEqual(["s-new"]);
  });

  it("does not import the legacy stats.json when stats.jsonl fails with a non-ENOENT error", () => {
    const dir = mk();
    const legacyPath = path.join(dir, "stats.json");
    const filePath = path.join(dir, "stats.jsonl");
    const legacyBytes = `${JSON.stringify([makeRecord({ ts: 1 })])}\n`;
    fs.writeFileSync(legacyPath, legacyBytes);
    fs.mkdirSync(filePath);

    expect(loadLocalStats(filePath)).toEqual([]);
    expect(fs.statSync(filePath).isDirectory()).toBe(true);
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyBytes);
  });

  it("toTurnStatRecord clamps invalid counts and derives total tokens from usage", () => {
    expect(
      toTurnStatRecord(
        makeEvent({
          usage: { inputTokens: 120, outputTokens: 80, thoughtTokens: 40, cachedReadTokens: -10 },
        }),
      ),
    ).toMatchObject({
      inputTokens: 120,
      outputTokens: 80,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 40,
      totalTokens: 240,
    });
    expect(toTurnStatRecord(makeEvent()).totalTokens).toBe(350);
  });

  it("two stores on one file keep every interleaved turn and notify subscribers", () => {
    const filePath = path.join(mk(), "stats.jsonl");
    const storeA = createLocalStatsStore(filePath);
    const storeB = createLocalStatsStore(filePath);

    const listenerA = vi.fn();
    const unsubA = storeA.subscribe(listenerA);
    const refBefore = storeA.getTurns();
    expect(storeA.getTurns()).toBe(refBefore);

    for (let i = 0; i < 3; i += 1) {
      storeA.recordTurn(makeEvent({ ts: 1000 + i, sessionId: "s-a" }));
      storeB.recordTurn(makeEvent({ ts: 2000 + i, sessionId: "s-b" }));
    }

    storeA.flushSync();
    storeB.flushSync();
    expect(loadLocalStats(filePath)).toHaveLength(6);
    expect(storeA.getTurns()).toHaveLength(3);
    expect(storeA.getTurns()).not.toBe(refBefore);
    expect(listenerA).toHaveBeenCalledTimes(3);

    unsubA();
    storeA.recordTurn(makeEvent({ ts: 5000 }));
    expect(listenerA).toHaveBeenCalledTimes(3);
    storeA.flushSync();
    expect(loadLocalStats(filePath)).toHaveLength(7);
  });

  describe("summarizeStats", () => {
    it("filters all / 7d / 30d ranges, computes aggregates, favoriteModelId, heatmap, and perModel tokensPerDay", () => {
      // Reference day: 2026-12-07 local time
      const now = localDayTs(2026, 11, 7, 18);
      const turns: TurnStatRecord[] = [
        // Day 0 (2026-12-07): 2 turns across 2 models
        makeRecord({
          ts: localDayTs(2026, 11, 7, 9),
          sessionId: "s-today",
          modelId: "gemini-4-neon",
          inputTokens: 100,
          outputTokens: 200,
          cachedReadTokens: 40,
          cachedWriteTokens: 10,
          thoughtTokens: 50,
          totalTokens: 350,
        }),
        makeRecord({
          ts: localDayTs(2026, 11, 7, 14),
          sessionId: "s-today",
          modelId: "claude-opus-5-5",
          inputTokens: 300,
          outputTokens: 400,
          cachedReadTokens: 60,
          cachedWriteTokens: 20,
          thoughtTokens: 100,
          totalTokens: 0, // fallback: 300 + 400 + 100 = 800
        }),
        // Day -6 (2026-12-01): inside 7d (today - 6 days .. today)
        makeRecord({
          ts: localDayTs(2026, 11, 1, 10),
          sessionId: "s-6d",
          modelId: "gemini-4-neon",
          inputTokens: 100,
          outputTokens: 150,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 50,
          totalTokens: 300,
        }),
        // Day -7 (2026-11-30): outside 7d, inside 30d
        makeRecord({
          ts: localDayTs(2026, 10, 30, 10),
          sessionId: "s-7d",
          modelId: "gemini-4-neon",
          inputTokens: 200,
          outputTokens: 200,
          cachedReadTokens: 10,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 400,
        }),
        // Day -29 (2026-11-08): inside 30d (today - 29 days .. today)
        makeRecord({
          ts: localDayTs(2026, 10, 8, 10),
          sessionId: "s-29d",
          modelId: "claude-opus-5-5",
          inputTokens: 500,
          outputTokens: 500,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 200,
          totalTokens: 1200,
        }),
        // Day -30 (2026-11-07): outside 30d, inside 365d heatmap & all
        makeRecord({
          ts: localDayTs(2026, 10, 7, 10),
          sessionId: "s-30d",
          modelId: "claude-sonnet-5-5",
          inputTokens: 100,
          outputTokens: 100,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 200,
        }),
        // Day -400 (2025-11-02): outside 365d heatmap, inside all
        makeRecord({
          ts: localDayTs(2025, 10, 2, 10),
          sessionId: "s-old",
          modelId: "gemini-4-carbon",
          inputTokens: 50,
          outputTokens: 50,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          thoughtTokens: 0,
          totalTokens: 100,
        }),
      ];

      const summary7d = summarizeStats(turns, "7d", now);
      expect(summary7d.range).toBe("7d");
      expect(summary7d.turns).toBe(3);
      expect(summary7d.sessions).toBe(2);
      expect(summary7d.activeDays).toBe(2);
      expect(summary7d.inputTokens).toBe(500);
      expect(summary7d.outputTokens).toBe(750);
      expect(summary7d.cachedReadTokens).toBe(100);
      expect(summary7d.cachedWriteTokens).toBe(30);
      expect(summary7d.thoughtTokens).toBe(200);
      expect(summary7d.totalTokens).toBe(350 + 800 + 300);
      // gemini-4-neon has 2 turns (650 tokens), claude-opus-5-5 has 1 turn (800 tokens) -> favorite by highest turns
      expect(summary7d.favoriteModelId).toBe("gemini-4-neon");
      // perModel sorted by totalTokens descending, tokensPerDay = totalTokens / 7
      expect(summary7d.perModel).toEqual([
        { modelId: "claude-opus-5-5", totalTokens: 800, turns: 1, tokensPerDay: 800 / 7 },
        { modelId: "gemini-4-neon", totalTokens: 650, turns: 2, tokensPerDay: 650 / 7 },
      ]);
      // Year heatmap covers last 365 days regardless of 7d numeric range
      expect(summary7d.heatmap).toEqual([
        { dateKey: "2026-11-07", tokens: 200, turns: 1 },
        { dateKey: "2026-11-08", tokens: 1200, turns: 1 },
        { dateKey: "2026-11-30", tokens: 400, turns: 1 },
        { dateKey: "2026-12-01", tokens: 300, turns: 1 },
        { dateKey: "2026-12-07", tokens: 1150, turns: 2 },
      ]);

      const summary30d = summarizeStats(turns, "30d", now);
      expect(summary30d.turns).toBe(5);
      expect(summary30d.sessions).toBe(4);
      expect(summary30d.activeDays).toBe(4);
      expect(summary30d.totalTokens).toBe(350 + 800 + 300 + 400 + 1200);
      expect(summary30d.perModel[0]).toEqual({
        modelId: "claude-opus-5-5",
        totalTokens: 2000,
        turns: 2,
        tokensPerDay: 2000 / 30,
      });

      const summaryAll = summarizeStats(turns, "all", now);
      expect(summaryAll.turns).toBe(7);
      expect(summaryAll.sessions).toBe(6);
      expect(summaryAll.totalTokens).toBe(350 + 800 + 300 + 400 + 1200 + 200 + 100);
      // Span from 2025-11-02 to 2026-12-07 inclusive = 401 days
      expect(summaryAll.perModel[0]).toEqual({
        modelId: "claude-opus-5-5",
        totalTokens: 2000,
        turns: 2,
        tokensPerDay: 2000 / 401,
      });
    });

    it("tie-breaks favoriteModelId by highest totalTokens when turn counts are equal", () => {
      const now = localDayTs(2026, 11, 7);
      const turns = [
        makeRecord({ ts: now, modelId: "gemini-4-neon", totalTokens: 500 }),
        makeRecord({ ts: now, modelId: "claude-opus-5-5", totalTokens: 900 }),
      ];
      expect(summarizeStats(turns, "all", now).favoriteModelId).toBe("claude-opus-5-5");
    });

    it("computes currentStreakDays (ending today or yesterday) and longestStreakDays accurately", () => {
      const now = localDayTs(2026, 11, 7, 15);

      // Case 1: active streak ending today (Dec 5, 6, 7 = 3), plus earlier 4-day streak (Nov 10..13)
      const turnsToday = [
        localDayTs(2026, 10, 10),
        localDayTs(2026, 10, 11),
        localDayTs(2026, 10, 12),
        localDayTs(2026, 10, 13),
        localDayTs(2026, 11, 5),
        localDayTs(2026, 11, 6),
        localDayTs(2026, 11, 7),
      ].map((ts) => makeRecord({ ts }));
      const s1 = summarizeStats(turnsToday, "all", now);
      expect(s1.currentStreakDays).toBe(3);
      expect(s1.longestStreakDays).toBe(4);

      // Case 2: active streak ending yesterday (Dec 5, 6 = 2) when today (Dec 7) has 0 turns
      const turnsYesterday = [
        localDayTs(2026, 11, 5),
        localDayTs(2026, 11, 6),
      ].map((ts) => makeRecord({ ts }));
      const s2 = summarizeStats(turnsYesterday, "all", now);
      expect(s2.currentStreakDays).toBe(2);
      expect(s2.longestStreakDays).toBe(2);

      // Case 3: gap yesterday & today -> current streak is 0, longest streak preserved
      const turnsBroken = [
        localDayTs(2026, 11, 3),
        localDayTs(2026, 11, 4),
        localDayTs(2026, 11, 5),
      ].map((ts) => makeRecord({ ts }));
      const s3 = summarizeStats(turnsBroken, "all", now);
      expect(s3.currentStreakDays).toBe(0);
      expect(s3.longestStreakDays).toBe(3);
    });
  });

  describe("computeEffortMultiplier", () => {
    it("returns null when defaultLevel is null, target equals default, fewer than 5 turns exist, or default mean <= 0", () => {
      const turns = Array.from({ length: MIN_TURNS_FOR_EFFORT_MULTIPLIER }, (_, i) =>
        makeRecord({ ts: 1000 + i, modelId: "gemini-4-neon", effort: "high", totalTokens: 2000 }),
      ).concat(
        Array.from({ length: MIN_TURNS_FOR_EFFORT_MULTIPLIER - 1 }, (_, i) =>
          makeRecord({ ts: 2000 + i, modelId: "gemini-4-neon", effort: "medium", totalTokens: 1000 }),
        ),
      );

      expect(computeEffortMultiplier(turns, "gemini-4-neon", "high", null)).toBeNull();
      expect(computeEffortMultiplier(turns, "gemini-4-neon", "medium", "medium")).toBeNull();
      // Only 4 medium turns -> < 5
      expect(computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium")).toBeNull();

      // Add 5th medium turn, but all medium turns have 0 tokens -> defaultMean === 0 -> null
      const zeroMediumTurns = Array.from({ length: 5 }, (_, i) =>
        makeRecord({
          ts: 1000 + i,
          modelId: "gemini-4-neon",
          effort: "high",
          totalTokens: 2000,
        }),
      ).concat(
        Array.from({ length: 5 }, (_, i) =>
          makeRecord({
            ts: 2000 + i,
            modelId: "gemini-4-neon",
            effort: "medium",
            inputTokens: 0,
            outputTokens: 0,
            thoughtTokens: 0,
            totalTokens: 0,
          }),
        ),
      );
      expect(computeEffortMultiplier(zeroMediumTurns, "gemini-4-neon", "high", "medium")).toBeNull();
    });

    it("computes ratio over most recent up to 20 turns per level on matching base model, ignoring other models", () => {
      const turns: TurnStatRecord[] = [
        // 5 baseline medium turns on gemini-4-neon: mean = 1000
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({
            ts: 1000 + i,
            modelId: "gemini-4-neon",
            effort: "medium",
            totalTokens: 1000,
          }),
        ),
        // 6 target high turns on gemini-4-neon (case/suffix variants): mean = 2100 -> 2.1×
        ...Array.from({ length: 6 }, (_, i) =>
          makeRecord({
            ts: 2000 + i,
            modelId: i === 0 ? "Gemini-4-Neon-high" : "gemini-4-neon",
            effort: "high",
            totalTokens: i === 5 ? 0 : 2100,
            inputTokens: 1000,
            outputTokens: 700,
            thoughtTokens: 400, // fallback for i===5 gives 2100
          }),
        ),
        // Different model turns should be ignored completely
        ...Array.from({ length: 10 }, (_, i) =>
          makeRecord({
            ts: 3000 + i,
            modelId: "claude-opus-5-5",
            effort: "high",
            totalTokens: 99999,
          }),
        ),
      ];

      expect(computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium")).toEqual({
        ratio: 2.1,
        targetCount: 6,
        defaultCount: 5,
        defaultLevel: "medium",
      });

      // Exact integer ratio
      const exactTurns: TurnStatRecord[] = [
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({ ts: 1000 + i, modelId: "gemini-4-neon", effort: "medium", totalTokens: 500 }),
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({ ts: 2000 + i, modelId: "gemini-4-neon", effort: "high", totalTokens: 1000 }),
        ),
      ];
      expect(computeEffortMultiplier(exactTurns, "gemini-4-neon", "high", "medium")).toEqual({
        ratio: 2,
        targetCount: 5,
        defaultCount: 5,
        defaultLevel: "medium",
      });

      // Caps at most recent 20 turns
      const cappedTurns: TurnStatRecord[] = [
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({ ts: 100 + i, modelId: "gemini-4-neon", effort: "medium", totalTokens: 1000 }),
        ),
        // 5 older outlier high turns (ts 200..204) should fall out of the 20-turn window
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({ ts: 200 + i, modelId: "gemini-4-neon", effort: "high", totalTokens: 50000 }),
        ),
        // 20 recent high turns (ts 300..319) with 1600 tokens -> 1.6×
        ...Array.from({ length: 20 }, (_, i) =>
          makeRecord({ ts: 300 + i, modelId: "gemini-4-neon", effort: "high", totalTokens: 1600 }),
        ),
      ];
      expect(computeEffortMultiplier(cappedTurns, "gemini-4-neon", "high", "medium")).toEqual({
        ratio: 1.6,
        targetCount: 20,
        defaultCount: 5,
        defaultLevel: "medium",
      });
    });

    it("returns null when the selected level averages 0 tokens", () => {
      const turns: TurnStatRecord[] = [
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({ ts: 1000 + i, modelId: "gemini-4-neon", effort: "medium", totalTokens: 1000 }),
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          makeRecord({
            ts: 2000 + i,
            modelId: "gemini-4-neon",
            effort: "high",
            inputTokens: 0,
            outputTokens: 0,
            thoughtTokens: 0,
            totalTokens: 0,
          }),
        ),
      ];

      expect(computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium")).toBeNull();
    });

    test("computeEffortMultiplier reverse-scans 20,000 turns in <10 ms", () => {
      const turns: TurnStatRecord[] = [];
      for (let i = 0; i < 19_960; i += 1) {
        turns.push(
          makeRecord({
            ts: 1000 + i,
            modelId: i < 50 ? "gemini-4-neon" : "claude-opus-5-5",
            effort: i < 50 ? "high" : "medium",
            totalTokens: 99_999,
          }),
        );
      }
      for (let i = 0; i < 20; i += 1) {
        turns.push(
          makeRecord({
            ts: 30_000 + i,
            modelId: "gemini-4-neon",
            effort: "medium",
            totalTokens: 1000,
          }),
        );
      }
      for (let i = 0; i < 20; i += 1) {
        turns.push(
          makeRecord({
            ts: 40_000 + i,
            modelId: "gemini-4-neon",
            effort: "high",
            totalTokens: 2500,
          }),
        );
      }

      const start = performance.now();
      const result = computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium");
      const elapsedMs = performance.now() - start;

      expect(elapsedMs).toBeLessThan(10);
      expect(result).toEqual({
        ratio: 2.5,
        targetCount: 20,
        defaultCount: 20,
        defaultLevel: "medium",
      });
    });
  });

  test("Review Focus #5: createLocalStatsStore defers reading stats.jsonl until getTurns() or subscribe()", () => {
    const dir = mk();
    const filePath = path.join(dir, "stats.jsonl");
    const lines = Array.from({ length: 2000 }, (_, i) =>
      JSON.stringify(makeRecord({ ts: 1000 + i, sessionId: `s-${i}` })),
    );
    fs.writeFileSync(filePath, `${lines.join("\n")}\n`);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const store1 = createLocalStatsStore(filePath);
    expect(readSpy).not.toHaveBeenCalled();
    expect(store1.getTurns()).toHaveLength(2000);
    expect(readSpy).toHaveBeenCalledTimes(1);

    readSpy.mockClear();
    const store2 = createLocalStatsStore(filePath);
    expect(readSpy).not.toHaveBeenCalled();
    const unsub = store2.subscribe(() => {});
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(store2.getTurns()).toHaveLength(2000);
    expect(readSpy).toHaveBeenCalledTimes(1);
    unsub();
  });

  test("Review Focus #3: recordTurn + flushSync persists valid JSONL lines after truncated tail with mode 0600", () => {
    const dir = mk();
    const filePath = path.join(dir, "stats.jsonl");
    fs.writeFileSync(filePath, '{"ts":1,', { mode: 0o600 });

    const store = createLocalStatsStore(filePath);
    store.recordTurn(makeEvent({ ts: 5000, sessionId: "s-1" }));
    store.recordTurn(makeEvent({ ts: 6000, sessionId: "s-2" }));
    // Buffered until flushSync() or async timer drains.
    expect(loadLocalStats(filePath)).toEqual([]);
    store.flushSync();

    if (process.platform !== "win32") {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    }
    expect(loadLocalStats(filePath).map((r) => r.sessionId)).toEqual(["s-1", "s-2"]);

    const freshPath = path.join(dir, "fresh-stats.jsonl");
    const freshStore = createLocalStatsStore(freshPath);
    freshStore.recordTurn(makeEvent({ ts: 7000, sessionId: "s-fresh" }));
    freshStore.flushSync?.();
    if (process.platform !== "win32") {
      expect(fs.statSync(freshPath).mode & 0o777).toBe(0o600);
    }
    expect(loadLocalStats(freshPath).map((r) => r.sessionId)).toEqual(["s-fresh"]);
  });

  it("persists every turn in an oversized batch when the file is writable", () => {
    const filePath = path.join(mk(), "stats.jsonl");
    const store = createLocalStatsStore(filePath);
    const events = Array.from({ length: 550 }, (_, i) =>
      makeEvent({ ts: 1000 + i, sessionId: `s-${i}` }),
    );
    for (const event of events) {
      store.recordTurn(event);
    }

    store.flushSync();
    expect(loadLocalStats(filePath).map((record) => record.sessionId)).toEqual(
      events.map((event) => event.sessionId),
    );
  });

  it("caps the pending retry buffer on repeated flushSync failures, dropping oldest", () => {
    const dir = mk();
    const filePath = path.join(dir, "stats.jsonl");
    // Make stats.jsonl a directory so flushSync repeatedly fails with EISDIR.
    fs.mkdirSync(filePath);

    const store = createLocalStatsStore(filePath);
    for (let i = 0; i < 550; i += 1) {
      store.recordTurn(makeEvent({ ts: 1000 + i, sessionId: `s-${i}` }));
      expect(() => store.flushSync()).toThrow();
    }

    // Recover disk path and verify only the newest 500 entries were kept.
    fs.rmdirSync(filePath);
    store.flushSync();
    const flushed = loadLocalStats(filePath);
    expect(flushed).toHaveLength(500);
    expect(flushed[0]?.sessionId).toBe("s-50");
    expect(flushed[499]?.sessionId).toBe("s-549");
  });
});

// ---- heatmap ----
// Wednesday 2026-07-15, local noon.
const NOW = new Date(2026, 6, 15, 12).getTime();
const key = (daysAgo: number): string =>
  formatLocalDateKey(new Date(2026, 6, 15 - daysAgo, 12).getTime());

describe("buildHeatmapGrid", () => {
  it("builds 7 rows with future days blank and today's intensity in its weekday row", () => {
    const grid = buildHeatmapGrid(
      [
        { dateKey: key(0), tokens: 100, turns: 1 },
        { dateKey: key(7), tokens: 25, turns: 1 },
      ],
      2,
      7,
      NOW,
    );
    expect(grid).toHaveLength(7);
    // Today is Wednesday (row 3), last week column.
    expect(grid[3]).toBe("░█");
    // Thursday..Saturday of the current week are in the future.
    expect(grid[4]).toBe("· ");
    expect(grid[6]).toBe("· ");
  });

  it("collapses to a single row of weekly totals when rowsCount is 1", () => {
    const grid = buildHeatmapGrid(
      [
        { dateKey: key(0), tokens: 100, turns: 1 },
        { dateKey: key(8), tokens: 50, turns: 1 },
      ],
      2,
      1,
      NOW,
    );
    expect(grid).toEqual(["▒█"]);
  });

});
