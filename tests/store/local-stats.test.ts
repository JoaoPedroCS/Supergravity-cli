import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeEffortMultiplier,
  createLocalStatsStore,
  loadLocalStats,
  appendLocalStat,
  sanitizeTurnRecord,
  toTurnStatRecord,
  summarizeStats,
  type TurnStatRecord,
  formatLocalDateKey,
} from "../../src/store/local-stats.js";
import { type TurnCompletedEvent } from "../../src/store/session-store.js";
import { buildHeatmapGrid } from "../../src/ui/settings/heatmap.js";

// ---- local-stats ----
// Every date is built as local noon (or a given hour) N days before the fixed "today",
// 2026-12-07, so a DST change can never move a turn to another day.
const day = (daysAgo: number, hour = 12): number => new Date(2026, 11, 7 - daysAgo, hour).getTime();

function makeRecord(overrides: Partial<TurnStatRecord> = {}): TurnStatRecord {
  return {
    ts: day(0),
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
    ts: day(0),
    sessionId: "sess-1",
    modelId: "gemini-4-neon",
    effort: "medium",
    usage: { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 350 },
    ...overrides,
  };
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

  const valid = makeRecord({ ts: 1700000000000, sessionId: "s-valid" });
  const a = makeRecord({ ts: 1, sessionId: "a" });
  const b = makeRecord({ ts: 2, sessionId: "b" });
  it.each([
    { row: "missing file", raw: undefined, expected: [] },
    { row: "empty file", raw: "", expected: [] },
    { row: "broken JSON", raw: "{not json\n", expected: [] },
    { row: "non-record JSON", raw: "null\n42\n{}\n", expected: [] },
    { row: "blank lines", raw: "\n\n", expected: [] },
    {
      row: "invalid records around a valid one",
      raw: `${[
        "null",
        '"bad"',
        JSON.stringify({ ts: "nope", sessionId: "s1", modelId: "m1", effort: "low", totalTokens: 10 }),
        JSON.stringify({ ts: 1700000000001, sessionId: "", modelId: "m1", effort: "low", totalTokens: 10 }),
        JSON.stringify({ ts: 1700000000002, sessionId: "s2", modelId: "m1", effort: "low", totalTokens: -5 }),
        JSON.stringify({ ts: 1700000000003, sessionId: "s3", modelId: "m1", effort: "low" }),
        JSON.stringify(valid),
      ].join("\n")}\n`,
      expected: [valid],
    },
    {
      row: "truncated last line",
      raw: `${JSON.stringify(a)}\n${JSON.stringify(b)}\n{"ts":1,`,
      expected: [a, b],
    },
  ])("loadLocalStats keeps only valid lines and never throws: $row", ({ raw, expected }) => {
    const filePath = path.join(mk(), "stats.jsonl");
    if (raw !== undefined) fs.writeFileSync(filePath, raw);
    expect(loadLocalStats(filePath)).toEqual(expected);
  });

  it.each([
    { row: "array", legacy: [makeRecord({ ts: 1 }), makeRecord({ ts: 2 })], loaded: 2 },
    { row: "{ turns: [] }", legacy: { turns: [makeRecord({ ts: 1 }), makeRecord({ ts: 2 })] }, loaded: 2 },
    { row: "no valid records", legacy: [], loaded: 0 },
  ])("imports a legacy stats.json ($row) once and leaves it byte-identical", ({ legacy, loaded }) => {
    const dir = mk();
    const legacyPath = path.join(dir, "stats.json");
    const filePath = path.join(dir, "stats.jsonl");
    const legacyBytes = `${JSON.stringify(legacy)}\n`;
    fs.writeFileSync(legacyPath, legacyBytes);

    expect(loadLocalStats(filePath)).toHaveLength(loaded);
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyBytes);
    expect(fs.existsSync(filePath)).toBe(loaded > 0);
    // Later loads read the jsonl; new turns neither re-import nor modify the legacy file.
    appendLocalStat(makeRecord({ ts: 3 }), filePath);
    expect(loadLocalStats(filePath)).toHaveLength(loaded + 1);
    expect(fs.readFileSync(legacyPath, "utf8")).toBe(legacyBytes);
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

  it.each([
    { row: "a negative ts", raw: { ...valid, ts: -1 }, expected: null },
    { row: "a NaN ts", raw: { ...valid, ts: Number.NaN }, expected: null },
    { row: "an empty sessionId", raw: { ...valid, sessionId: "" }, expected: null },
    { row: "a non-string modelId", raw: { ...valid, modelId: 7 }, expected: null },
    { row: "a non-string effort", raw: { ...valid, effort: null }, expected: null },
    { row: "no token field", raw: { ts: 1, sessionId: "s", modelId: "m", effort: "low" }, expected: null },
    { row: "a negative token field", raw: { ...valid, cachedReadTokens: -1 }, expected: null },
    { row: "an infinite token field", raw: { ...valid, inputTokens: Number.POSITIVE_INFINITY }, expected: null },
    { row: "a full record", raw: valid, expected: valid },
    {
      row: "missing token fields (0, total = input + output + thought)",
      raw: { ts: 1, sessionId: "s", modelId: "m", effort: "low", inputTokens: 5, thoughtTokens: 2 },
      expected: {
        ts: 1,
        sessionId: "s",
        modelId: "m",
        effort: "low",
        inputTokens: 5,
        outputTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 2,
        totalTokens: 7,
      },
    },
  ])("sanitizeTurnRecord: $row", ({ raw, expected }) => {
    expect(sanitizeTurnRecord(raw)).toEqual(expected);
  });

  it.each([
    {
      row: "negative counts clamp to 0 and the total derives from usage",
      usage: { inputTokens: 120, outputTokens: 80, thoughtTokens: 40, cachedReadTokens: -10 },
      expected: {
        inputTokens: 120,
        outputTokens: 80,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 40,
        totalTokens: 240,
      },
    },
    {
      row: "a reported total is kept",
      usage: { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 350 },
      expected: { totalTokens: 350 },
    },
  ])("toTurnStatRecord: $row", ({ usage, expected }) => {
    expect(toTurnStatRecord(makeEvent({ usage }))).toMatchObject(expected);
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
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(day(0, 18));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("filters all / 7d / 30d ranges, computes aggregates, favoriteModelId, heatmap, and perModel tokensPerDay", () => {
      const rec = (
        daysAgo: number,
        hour: number,
        sessionId: string,
        modelId: string,
        t: [input: number, output: number, cachedRead: number, cachedWrite: number, thought: number, total: number],
      ): TurnStatRecord =>
        makeRecord({
          ts: day(daysAgo, hour),
          sessionId,
          modelId,
          inputTokens: t[0],
          outputTokens: t[1],
          cachedReadTokens: t[2],
          cachedWriteTokens: t[3],
          thoughtTokens: t[4],
          totalTokens: t[5],
        });
      const turns: TurnStatRecord[] = [
        // Today: 2 turns across 2 models. totalTokens 0 falls back to 300 + 400 + 100 = 800.
        rec(0, 9, "s-today", "gemini-4-neon", [100, 200, 40, 10, 50, 350]),
        rec(0, 14, "s-today", "claude-opus-5-5", [300, 400, 60, 20, 100, 0]),
        rec(6, 10, "s-6d", "gemini-4-neon", [100, 150, 0, 0, 50, 300]), // last day inside 7d
        rec(7, 10, "s-7d", "gemini-4-neon", [200, 200, 10, 0, 0, 400]), // outside 7d, inside 30d
        rec(29, 10, "s-29d", "claude-opus-5-5", [500, 500, 0, 0, 200, 1200]), // last day inside 30d
        rec(30, 10, "s-30d", "claude-sonnet-5-5", [100, 100, 0, 0, 0, 200]), // outside 30d, inside the year heatmap
        rec(400, 10, "s-old", "gemini-4-carbon", [50, 50, 0, 0, 0, 100]), // outside the heatmap, inside all
      ];

      const summary7d = summarizeStats(turns, "7d");
      expect(summary7d).toMatchObject({
        range: "7d",
        turns: 3,
        sessions: 2,
        activeDays: 2,
        inputTokens: 500,
        outputTokens: 750,
        cachedReadTokens: 100,
        cachedWriteTokens: 30,
        thoughtTokens: 200,
        totalTokens: 350 + 800 + 300,
        // gemini-4-neon has 2 turns (650 tokens), claude-opus-5-5 has 1 (800): most turns wins.
        favoriteModelId: "gemini-4-neon",
      });
      // perModel sorted by totalTokens descending, tokensPerDay = totalTokens / 7
      expect(summary7d.perModel).toEqual([
        { modelId: "claude-opus-5-5", totalTokens: 800, turns: 1, tokensPerDay: 800 / 7 },
        { modelId: "gemini-4-neon", totalTokens: 650, turns: 2, tokensPerDay: 650 / 7 },
      ]);
      // The year heatmap covers the last 365 days whatever the numeric range.
      expect(summary7d.heatmap).toEqual([
        { dateKey: "2026-11-07", tokens: 200, turns: 1 },
        { dateKey: "2026-11-08", tokens: 1200, turns: 1 },
        { dateKey: "2026-11-30", tokens: 400, turns: 1 },
        { dateKey: "2026-12-01", tokens: 300, turns: 1 },
        { dateKey: "2026-12-07", tokens: 1150, turns: 2 },
      ]);

      const summary30d = summarizeStats(turns, "30d");
      expect(summary30d).toMatchObject({
        turns: 5,
        sessions: 4,
        activeDays: 4,
        totalTokens: 350 + 800 + 300 + 400 + 1200,
      });
      expect(summary30d.perModel[0]).toEqual({
        modelId: "claude-opus-5-5",
        totalTokens: 2000,
        turns: 2,
        tokensPerDay: 2000 / 30,
      });

      const summaryAll = summarizeStats(turns, "all");
      expect(summaryAll).toMatchObject({
        turns: 7,
        sessions: 6,
        totalTokens: 350 + 800 + 300 + 400 + 1200 + 200 + 100,
      });
      // Span from 400 days ago to today inclusive = 401 days
      expect(summaryAll.perModel[0]).toEqual({
        modelId: "claude-opus-5-5",
        totalTokens: 2000,
        turns: 2,
        tokensPerDay: 2000 / 401,
      });
    });

    it.each([
      {
        row: "equal turns: more tokens wins",
        turns: [
          ["gemini-4-neon", 500],
          ["claude-opus-5-5", 900],
        ],
        favorite: "claude-opus-5-5",
        order: ["claude-opus-5-5", "gemini-4-neon"],
      },
      {
        row: "equal turns and tokens: lexical order wins, whatever the insertion order",
        turns: [
          ["model-b", 500],
          ["model-a", 500],
          ["model-c", 500],
        ],
        favorite: "model-a",
        order: ["model-a", "model-b", "model-c"],
      },
      {
        row: "perModel breaks a token tie by turn count",
        turns: [
          ["model-a", 500],
          ["model-b", 250],
          ["model-b", 250],
        ],
        favorite: "model-b",
        order: ["model-b", "model-a"],
      },
    ] as const)("tie-breaks favoriteModelId and perModel: $row", ({ turns, favorite, order }) => {
      const summary = summarizeStats(
        turns.map(([modelId, totalTokens]) => makeRecord({ modelId, totalTokens })),
        "all",
      );
      expect(summary.favoriteModelId).toBe(favorite);
      expect(summary.perModel.map((m) => m.modelId)).toEqual(order);
    });

    it.each([
      { row: "streak ending today, plus a longer old one", days: [27, 26, 25, 24, 2, 1, 0], current: 3, longest: 4 },
      { row: "streak ending yesterday when today has no turns", days: [2, 1], current: 2, longest: 2 },
      { row: "gap yesterday and today", days: [4, 3, 2], current: 0, longest: 3 },
      { row: "no turns", days: [], current: 0, longest: 0 },
      { row: "future-dated days are skipped for the current streak", days: [1, 0, -1], current: 2, longest: 3 },
    ])("currentStreakDays and longestStreakDays: $row", ({ days, current, longest }) => {
      const summary = summarizeStats(
        days.map((n) => makeRecord({ ts: day(n) })),
        "all",
      );
      expect(summary.currentStreakDays).toBe(current);
      expect(summary.longestStreakDays).toBe(longest);
    });
  });

  describe("computeEffortMultiplier", () => {
    let seq = 0;
    /** `n` turns at `effort`, each spending `tokens` (0 makes every token field 0). */
    const runs = (effort: string, n: number, tokens: number, modelId = "gemini-4-neon"): TurnStatRecord[] =>
      Array.from({ length: n }, () =>
        makeRecord({
          ts: (seq += 1),
          modelId,
          effort,
          totalTokens: tokens,
          ...(tokens === 0 ? { inputTokens: 0, outputTokens: 0, thoughtTokens: 0 } : {}),
        }),
      );

    it.each([
      {
        row: "no default level",
        turns: [...runs("high", 5, 2000), ...runs("medium", 5, 1000)],
        target: "high",
        def: null,
      },
      {
        row: "target equals default",
        turns: [...runs("high", 5, 2000), ...runs("medium", 5, 1000)],
        target: "medium",
        def: "medium",
      },
      {
        row: "fewer than 5 default turns",
        turns: [...runs("high", 5, 2000), ...runs("medium", 4, 1000)],
        target: "high",
        def: "medium",
      },
      {
        row: "default level averages 0 tokens",
        turns: [...runs("high", 5, 2000), ...runs("medium", 5, 0)],
        target: "high",
        def: "medium",
      },
      {
        row: "selected level averages 0 tokens",
        turns: [...runs("medium", 5, 1000), ...runs("high", 5, 0)],
        target: "high",
        def: "medium",
      },
      {
        row: "only other models have turns",
        turns: [...runs("high", 5, 2000, "claude-opus-5-5"), ...runs("medium", 5, 1000, "claude-opus-5-5")],
        target: "high",
        def: "medium",
      },
    ])("returns null: $row", ({ turns, target, def }) => {
      expect(computeEffortMultiplier(turns, "gemini-4-neon", target, def)).toBeNull();
    });

    it.each([
      {
        row: "base-model variants count, other models and the token fallback are honored",
        turns: [
          ...runs("medium", 5, 1000),
          // 6 target turns: a case/suffix variant of the model, and one whose totalTokens 0
          // falls back to 1000 + 700 + 400 = 2100 -> mean 2100 -> 2.1x
          ...Array.from({ length: 6 }, (_, i) =>
            makeRecord({
              ts: 2000 + i,
              modelId: i === 0 ? "Gemini-4-Neon-high" : "gemini-4-neon",
              effort: "high",
              totalTokens: i === 5 ? 0 : 2100,
              inputTokens: 1000,
              outputTokens: 700,
              thoughtTokens: 400,
            }),
          ),
          ...runs("high", 10, 99999, "claude-opus-5-5"),
        ],
        expected: { ratio: 2.1, targetCount: 6, defaultCount: 5, defaultLevel: "medium" },
      },
      {
        row: "exact integer ratio",
        turns: [...runs("medium", 5, 500), ...runs("high", 5, 1000)],
        expected: { ratio: 2, targetCount: 5, defaultCount: 5, defaultLevel: "medium" },
      },
      {
        row: "only the 20 most recent turns per level count",
        turns: [...runs("medium", 5, 1000), ...runs("high", 5, 50000), ...runs("high", 20, 1600)],
        expected: { ratio: 1.6, targetCount: 20, defaultCount: 5, defaultLevel: "medium" },
      },
    ])("computes the ratio: $row", ({ turns, expected }) => {
      expect(computeEffortMultiplier(turns, "gemini-4-neon", "high", "medium")).toEqual(expected);
    });

    it.each([
      { row: "default level filled last", order: ["high", "medium"] },
      { row: "target level filled last", order: ["medium", "high"] },
    ])("stops scanning once both levels have 20 turns ($row)", ({ order }) => {
      const tokens: Record<string, number> = { medium: 1000, high: 2500 };
      const turns = [
        ...runs("high", 50, 99_999),
        ...runs("medium", 5000, 99_999, "claude-opus-5-5"),
        ...runs(order[0]!, 20, tokens[order[0]!]!),
        ...runs(order[1]!, 20, tokens[order[1]!]!),
      ];
      let indexReads = 0;
      const counted = new Proxy(turns, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) indexReads += 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      expect(computeEffortMultiplier(counted, "gemini-4-neon", "high", "medium")).toEqual({
        ratio: 2.5,
        targetCount: 20,
        defaultCount: 20,
        defaultLevel: "medium",
      });
      expect(indexReads).toBe(40);
    });
  });

  it("Review Focus #5: createLocalStatsStore defers reading stats.jsonl until getTurns() or subscribe()", () => {
    const filePath = path.join(mk(), "stats.jsonl");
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

  it("recordTurn before the lazy load merges pending turns with the file once, without duplicates", () => {
    const filePath = path.join(mk(), "stats.jsonl");
    appendLocalStat(makeRecord({ ts: 1, sessionId: "on-disk" }), filePath);
    const store = createLocalStatsStore(filePath);
    store.recordTurn(makeEvent({ ts: 2, sessionId: "pending" }));

    expect(store.getTurns().map((r) => r.sessionId)).toEqual(["on-disk", "pending"]);
    store.flushSync();
    expect(store.getTurns().map((r) => r.sessionId)).toEqual(["on-disk", "pending"]);
    expect(
      createLocalStatsStore(filePath)
        .getTurns()
        .map((r) => r.sessionId),
    ).toEqual(["on-disk", "pending"]);
  });

  it("Review Focus #3: recordTurn buffers until a flush, then appends valid JSONL lines after a truncated tail", async () => {
    const filePath = path.join(mk(), "stats.jsonl");
    fs.writeFileSync(filePath, '{"ts":1,');

    const store = createLocalStatsStore(filePath);
    store.recordTurn(makeEvent({ ts: 5000, sessionId: "s-1" }));
    store.recordTurn(makeEvent({ ts: 6000, sessionId: "s-2" }));
    expect(loadLocalStats(filePath)).toEqual([]);
    store.flushSync();
    expect(loadLocalStats(filePath).map((r) => r.sessionId)).toEqual(["s-1", "s-2"]);

    // Without flushSync the zero-delay background flush writes the turn.
    store.recordTurn(makeEvent({ ts: 7000, sessionId: "s-3" }));
    await vi.waitFor(() => {
      expect(loadLocalStats(filePath).map((r) => r.sessionId)).toEqual(["s-1", "s-2", "s-3"]);
    });
  });

  it("persists every turn in an oversized batch when the file is writable", () => {
    const filePath = path.join(mk(), "stats.jsonl");
    const store = createLocalStatsStore(filePath);
    const events = Array.from({ length: 550 }, (_, i) => makeEvent({ ts: 1000 + i, sessionId: `s-${i}` }));
    for (const event of events) {
      store.recordTurn(event);
    }

    store.flushSync();
    expect(loadLocalStats(filePath).map((record) => record.sessionId)).toEqual(events.map((event) => event.sessionId));
  });

  it("caps the pending retry buffer on repeated flushSync failures, dropping oldest", () => {
    const filePath = path.join(mk(), "stats.jsonl");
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
const key = (daysAgo: number): string => formatLocalDateKey(new Date(2026, 6, 15 - daysAgo, 12).getTime());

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
