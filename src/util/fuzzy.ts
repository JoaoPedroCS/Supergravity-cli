const BOUNDARY_CHARS = new Set(["/", "-", "_", ".", " "]);

interface ScoreRows {
  first: Float64Array;
  second: Float64Array;
}

function isWordBoundary(candidate: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = candidate[index - 1]!;
  if (BOUNDARY_CHARS.has(prev)) {
    return true;
  }
  const curr = candidate[index]!;
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z";
}

function isSubsequence(queryLower: string, candidateLower: string): boolean {
  let qi = 0;
  for (let ci = 0; ci < candidateLower.length && qi < queryLower.length; ci += 1) {
    if (candidateLower[ci] === queryLower[qi]) {
      qi += 1;
    }
  }
  return qi === queryLower.length;
}

function scoreLowered(
  queryLower: string,
  candidate: string,
  candidateLower: string,
  rows: ScoreRows,
): number | null {
  if (queryLower.length === 0) {
    return 0;
  }
  if (
    queryLower.length > candidateLower.length ||
    !isSubsequence(queryLower, candidateLower)
  ) {
    return null;
  }
  if (queryLower === candidateLower) {
    return 10_000;
  }
  if (candidateLower.startsWith(queryLower)) {
    return 5_000;
  }

  const m = queryLower.length;
  const n = candidateLower.length;
  let prev = rows.first;
  let curr = rows.second;

  for (let i = 0; i < m; i += 1) {
    const qChar = queryLower[i]!;
    let runningGapBest = -Infinity;
    curr.fill(-Infinity, 0, n);

    for (let j = 0; j < n; j += 1) {
      if (i > 0 && j >= 2 && prev[j - 2] !== -Infinity) {
        runningGapBest = Math.max(runningGapBest, prev[j - 2]! + 5 * (j - 1));
      }
      if (candidateLower[j] !== qChar) {
        continue;
      }
      const boundaryBonus = isWordBoundary(candidate, j) ? 20 : 0;
      if (i === 0) {
        curr[j] = 10 + boundaryBonus - j;
        continue;
      }
      let best = -Infinity;
      if (j > 0 && prev[j - 1] !== -Infinity) {
        best = Math.max(best, prev[j - 1]! + 10 + 35 + boundaryBonus);
      }
      if (runningGapBest !== -Infinity) {
        best = Math.max(best, runningGapBest - 5 * j + 10 + boundaryBonus);
      }
      curr[j] = best;
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  let bestEnd = -Infinity;
  for (let j = 0; j < n; j += 1) {
    if (prev[j]! > bestEnd) {
      bestEnd = prev[j]!;
    }
  }
  return bestEnd - (n - m) * 0.1;
}

function createRows(length: number): ScoreRows {
  return {
    first: new Float64Array(length).fill(-Infinity),
    second: new Float64Array(length).fill(-Infinity),
  };
}

/**
 * Score a case-insensitive subsequence match of `query` against `candidate`.
 * Returns `null` when `query` is not a subsequence, `0` when `query` is empty,
 * and higher scores for exact > prefix > word/slash/hyphen boundary > contiguous > sparse.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  const candidateLower = candidate.toLowerCase();
  return scoreLowered(
    query.toLowerCase(),
    candidate,
    candidateLower,
    createRows(candidateLower.length),
  );
}

/**
 * Filter and rank `items` by `fuzzyScore(query, getText(item))` descending,
 * preserving original order on ties and when `query` is empty.
 * `getLowerText` may supply a pre-lowercased key for repeated searches.
 */
export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  getLowerText?: (item: T) => string,
): T[] {
  if (query.length === 0) {
    return items.slice();
  }
  const queryLower = query.toLowerCase();
  const scored: Array<{ item: T; score: number; index: number }> = [];
  let rows = createRows(0);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const candidate = getText(item);
    const candidateLower = getLowerText?.(item) ?? candidate.toLowerCase();
    if (candidateLower.length > rows.first.length) {
      rows = createRows(candidateLower.length);
    }
    const score = scoreLowered(queryLower, candidate, candidateLower, rows);
    if (score !== null) {
      scored.push({ item, score, index: i });
    }
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map((entry) => entry.item);
}
