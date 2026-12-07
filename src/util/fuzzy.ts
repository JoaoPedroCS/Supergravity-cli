const BOUNDARY_CHARS = new Set(["/", "-", "_", ".", " "]);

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

/**
 * Score a case-insensitive subsequence match of `query` against `candidate`.
 * Returns `null` when `query` is not a subsequence, `0` when `query` is empty,
 * and higher scores for exact > prefix > word/slash/hyphen boundary > contiguous > sparse.
 */
export function fuzzyScore(query: string, candidate: string): number | null {
  if (query.length === 0) {
    return 0;
  }
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (q.length > c.length || !isSubsequence(q, c)) {
    return null;
  }
  if (q === c) {
    return 10_000;
  }
  if (c.startsWith(q)) {
    return 5_000;
  }

  const m = q.length;
  const n = c.length;
  let prev = new Array<number>(n).fill(-Infinity);
  let curr = new Array<number>(n).fill(-Infinity);

  for (let i = 0; i < m; i += 1) {
    const qChar = q[i]!;
    let runningGapBest = -Infinity;
    curr.fill(-Infinity);

    for (let j = 0; j < n; j += 1) {
      if (i > 0 && j >= 2 && prev[j - 2] !== -Infinity) {
        runningGapBest = Math.max(runningGapBest, prev[j - 2]! + 5 * (j - 1));
      }
      if (c[j] !== qChar) {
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

/**
 * Filter and rank `items` by `fuzzyScore(query, getText(item))` descending,
 * preserving original order on ties and when `query` is empty.
 */
export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
): T[] {
  if (query.length === 0) {
    return items.slice();
  }
  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const score = fuzzyScore(query, getText(item));
    if (score !== null) {
      scored.push({ item, score, index: i });
    }
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map((entry) => entry.item);
}
