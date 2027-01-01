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

function isSubsequenceFrom(queryLower: string, candidateLower: string, firstMatch: number): boolean {
  let pos = firstMatch + 1;
  for (let qi = 1; qi < queryLower.length; qi += 1) {
    const found = candidateLower.indexOf(queryLower[qi]!, pos);
    if (found === -1) {
      return false;
    }
    pos = found + 1;
  }
  return true;
}

function scoreLowered(queryLower: string, candidate: string, candidateLower: string, rows: ScoreRows): number | null {
  const m = queryLower.length;
  if (m === 0) {
    return 0;
  }
  const n = candidateLower.length;
  if (m > n) {
    return null;
  }
  const q0 = queryLower[0]!;
  let firstIdx = candidateLower.indexOf(q0);
  if (firstIdx === -1) {
    return null;
  }
  if (firstIdx === 0 && candidateLower.startsWith(queryLower)) {
    return m === n ? 10_000 : 5_000;
  }
  if (m === 1) {
    let best = 10 + (isWordBoundary(candidate, firstIdx) ? 20 : 0) - firstIdx;
    while ((firstIdx = candidateLower.indexOf(q0, firstIdx + 1)) !== -1) {
      const s = 10 + (isWordBoundary(candidate, firstIdx) ? 20 : 0) - firstIdx;
      if (s > best) {
        best = s;
      }
    }
    return best - (n - 1) * 0.1;
  }
  if (!isSubsequenceFrom(queryLower, candidateLower, firstIdx)) {
    return null;
  }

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

export function fuzzyScore(query: string, candidate: string): number | null {
  const candidateLower = candidate.toLowerCase();
  return scoreLowered(query.toLowerCase(), candidate, candidateLower, createRows(candidateLower.length));
}

export interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

function mapLowerIndicesToOriginal(candidate: string, lowerIndices: readonly number[]): number[] {
  const lowerToOrig: number[] = [];
  for (let i = 0; i < candidate.length; i += 1) {
    const lowered = candidate[i]!.toLowerCase();
    for (let k = 0; k < lowered.length; k += 1) {
      lowerToOrig.push(i);
    }
  }
  const mapped: number[] = [];
  let last = -1;
  for (const idx of lowerIndices) {
    const orig = lowerToOrig[idx] ?? Math.min(idx, candidate.length - 1);
    if (orig !== last) {
      mapped.push(orig);
      last = orig;
    }
  }
  return mapped;
}

export function fuzzyMatch(query: string, candidate: string): FuzzyMatchResult | null {
  const queryLower = query.toLowerCase();
  const m = queryLower.length;
  if (m === 0) {
    return { score: 0, indices: [] };
  }
  const candidateLower = candidate.toLowerCase();
  const n = candidateLower.length;
  if (m > n) {
    return null;
  }
  const q0 = queryLower[0]!;
  let firstIdx = candidateLower.indexOf(q0);
  if (firstIdx === -1) {
    return null;
  }
  const mapIndices = (lowerIndices: number[]): number[] =>
    candidateLower.length === candidate.length ? lowerIndices : mapLowerIndicesToOriginal(candidate, lowerIndices);

  if (firstIdx === 0 && candidateLower.startsWith(queryLower)) {
    const indices = Array.from({ length: m }, (_, i) => i);
    return { score: m === n ? 10_000 : 5_000, indices: mapIndices(indices) };
  }
  if (m === 1) {
    let best = 10 + (isWordBoundary(candidate, firstIdx) ? 20 : 0) - firstIdx;
    let bestIdx = firstIdx;
    while ((firstIdx = candidateLower.indexOf(q0, firstIdx + 1)) !== -1) {
      const s = 10 + (isWordBoundary(candidate, firstIdx) ? 20 : 0) - firstIdx;
      if (s > best) {
        best = s;
        bestIdx = firstIdx;
      }
    }
    return { score: best - (n - 1) * 0.1, indices: mapIndices([bestIdx]) };
  }
  if (!isSubsequenceFrom(queryLower, candidateLower, firstIdx)) {
    return null;
  }

  let prev = new Float64Array(n).fill(-Infinity);
  let curr = new Float64Array(n).fill(-Infinity);
  const backptr = new Int32Array(m * n).fill(-1);

  for (let i = 0; i < m; i += 1) {
    const qChar = queryLower[i]!;
    let runningGapBest = -Infinity;
    let runningGapIdx = -1;
    curr.fill(-Infinity, 0, n);
    const rowOffset = i * n;

    for (let j = 0; j < n; j += 1) {
      if (i > 0 && j >= 2 && prev[j - 2] !== -Infinity) {
        const candidateGap = prev[j - 2]! + 5 * (j - 1);
        if (candidateGap > runningGapBest) {
          runningGapBest = candidateGap;
          runningGapIdx = j - 2;
        }
      }
      if (candidateLower[j] !== qChar) {
        continue;
      }
      const boundaryBonus = isWordBoundary(candidate, j) ? 20 : 0;
      if (i === 0) {
        curr[j] = 10 + boundaryBonus - j;
        continue;
      }
      const adj = j > 0 && prev[j - 1] !== -Infinity ? prev[j - 1]! + 10 + 35 + boundaryBonus : -Infinity;
      const gap = runningGapBest !== -Infinity ? runningGapBest - 5 * j + 10 + boundaryBonus : -Infinity;
      if (adj >= gap && adj !== -Infinity) {
        curr[j] = adj;
        backptr[rowOffset + j] = j - 1;
      } else if (gap !== -Infinity) {
        curr[j] = gap;
        backptr[rowOffset + j] = runningGapIdx;
      }
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  let bestEnd = -Infinity;
  let bestEndIdx = -1;
  for (let j = 0; j < n; j += 1) {
    if (prev[j]! > bestEnd) {
      bestEnd = prev[j]!;
      bestEndIdx = j;
    }
  }
  if (bestEndIdx === -1) {
    return null;
  }
  const indices = new Array<number>(m);
  let cursor = bestEndIdx;
  for (let i = m - 1; i >= 0; i -= 1) {
    indices[i] = cursor;
    cursor = backptr[i * n + cursor]!;
  }
  return { score: bestEnd - (n - m) * 0.1, indices: mapIndices(indices) };
}

interface ScoredEntry<T> {
  item: T;
  score: number;
  index: number;
}

function isWorse<T>(a: ScoredEntry<T>, b: ScoredEntry<T>): boolean {
  return a.score !== b.score ? a.score < b.score : a.index > b.index;
}

function siftUp<T>(heap: ScoredEntry<T>[], idx: number): void {
  let i = idx;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!isWorse(heap[i]!, heap[parent]!)) {
      break;
    }
    const tmp = heap[i]!;
    heap[i] = heap[parent]!;
    heap[parent] = tmp;
    i = parent;
  }
}

function siftDown<T>(heap: ScoredEntry<T>[], idx: number): void {
  const len = heap.length;
  let i = idx;
  while (true) {
    const left = (i << 1) + 1;
    const right = left + 1;
    let worst = i;
    if (left < len && isWorse(heap[left]!, heap[worst]!)) {
      worst = left;
    }
    if (right < len && isWorse(heap[right]!, heap[worst]!)) {
      worst = right;
    }
    if (worst === i) {
      break;
    }
    const tmp = heap[i]!;
    heap[i] = heap[worst]!;
    heap[worst] = tmp;
    i = worst;
  }
}

export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  getLowerText?: (item: T) => string,
  limit?: number,
  scoreBonus?: (item: T, baseScore: number) => number,
): T[] {
  const maxItems = limit === undefined ? undefined : Math.max(0, Math.floor(limit));
  if (maxItems === 0) {
    return [];
  }
  if (query.length === 0) {
    return maxItems === undefined ? items.slice() : items.slice(0, maxItems);
  }
  const queryLower = query.toLowerCase();
  const scored: ScoredEntry<T>[] = [];
  const bounded = maxItems !== undefined && maxItems < items.length;
  let rows = createRows(0);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const candidate = getText(item);
    const candidateLower = getLowerText?.(item) ?? candidate.toLowerCase();
    if (queryLower.length > 1 && candidateLower.length > rows.first.length) {
      rows = createRows(candidateLower.length);
    }
    const baseScore = scoreLowered(queryLower, candidate, candidateLower, rows);
    if (baseScore === null) {
      continue;
    }
    const score = scoreBonus !== undefined ? baseScore + scoreBonus(item, baseScore) : baseScore;
    if (!bounded) {
      scored.push({ item, score, index: i });
    } else if (scored.length < maxItems!) {
      scored.push({ item, score, index: i });
      siftUp(scored, scored.length - 1);
    } else if (score > scored[0]!.score) {
      scored[0] = { item, score, index: i };
      siftDown(scored, 0);
    }
  }
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return scored.map((entry) => entry.item);
}
