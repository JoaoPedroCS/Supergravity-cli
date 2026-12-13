export interface DiffOp {
  op: " " | "-" | "+";
  line: string;
}

export interface CollapsedDiffOp {
  op: " " | "-" | "+" | "…";
  line: string;
}

export interface DiffStats {
  added: number;
  removed: number;
}

const MAX_MYERS_EDITS = 2_000;
/**
 * Work shared by every search in one diff: Myers diagonal and snake steps, and the
 * per-line scans of the patience fallback. When it runs out, the gaps left are shown
 * as replaced, but anchors already found are still emitted unchanged.
 */
const DEFAULT_WORK_BUDGET = 20_000_000;

interface Budget {
  left: number;
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function pushReplaced(ops: DiffOp[], a: readonly string[], aLo: number, aHi: number, b: readonly string[], bLo: number, bHi: number): void {
  for (let i = aLo; i < aHi; i += 1) ops.push({ op: "-", line: a[i]! });
  for (let j = bLo; j < bHi; j += 1) ops.push({ op: "+", line: b[j]! });
}

/**
 * Myers O(ND) on `a[aLo..aLo+n)` against `b[bLo..bLo+m)`; false (nothing pushed) if it gives up.
 * It may spend at most half of what is left, so a patience pass can still find anchors after it.
 */
function appendMyersDiff(
  ops: DiffOp[],
  a: readonly string[],
  aLo: number,
  n: number,
  b: readonly string[],
  bLo: number,
  m: number,
  budget: Budget,
): boolean {
  const maxD = Math.min(n + m, MAX_MYERS_EDITS);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;
  const limit = budget.left / 2;
  let spent = 0;

  for (let d = 0; d <= maxD && foundD === -1; d += 1) {
    if (d > 0) {
      trace.push(v.slice(offset - (d - 1), offset + d));
    }
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      const from = x;
      while (x < n && y < m && a[aLo + x] === b[bLo + y]) {
        x += 1;
        y += 1;
      }
      spent += 1 + x - from;
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (spent >= limit && foundD === -1) break;
  }
  budget.left -= spent;
  if (foundD === -1) return false;

  const revOps: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d - 1]!;
    const prevOffset = d - 1;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[prevOffset + k - 1]! < prevV[prevOffset + k + 1]!)
        ? k + 1
        : k - 1;
    const prevX = prevV[prevOffset + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      revOps.push({ op: " ", line: a[aLo + x]! });
    }
    if (x === prevX) {
      y -= 1;
      revOps.push({ op: "+", line: b[bLo + y]! });
    } else {
      x -= 1;
      revOps.push({ op: "-", line: a[aLo + x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    revOps.push({ op: " ", line: a[aLo + x]! });
  }

  // Emit in forward order, placing removals before additions within each changed hunk.
  let idx = revOps.length - 1;
  while (idx >= 0) {
    if (revOps[idx]!.op === " ") {
      ops.push(revOps[idx]!);
      idx -= 1;
      continue;
    }
    const removals: DiffOp[] = [];
    const additions: DiffOp[] = [];
    while (idx >= 0 && revOps[idx]!.op !== " ") {
      const entry = revOps[idx]!;
      if (entry.op === "-") {
        removals.push(entry);
      } else {
        additions.push(entry);
      }
      idx -= 1;
    }
    for (const r of removals) ops.push(r);
    for (const add of additions) ops.push(add);
  }
  return true;
}

/**
 * Lines unique on both sides, as `[oldIndex, newIndex]` pairs in old-line order, reduced to the
 * longest run whose new indexes increase (patience diff's anchors).
 */
function patienceAnchors(
  a: readonly string[],
  aLo: number,
  aHi: number,
  b: readonly string[],
  bLo: number,
  bHi: number,
  budget: Budget,
): Array<[number, number]> {
  budget.left -= aHi - aLo + (bHi - bLo);
  const seen = new Map<string, { inA: number; aIdx: number; inB: number; bIdx: number }>();
  for (let i = aLo; i < aHi; i += 1) {
    const entry = seen.get(a[i]!);
    if (entry) entry.inA += 1;
    else seen.set(a[i]!, { inA: 1, aIdx: i, inB: 0, bIdx: -1 });
  }
  for (let j = bLo; j < bHi; j += 1) {
    const entry = seen.get(b[j]!);
    if (entry) {
      entry.inB += 1;
      entry.bIdx = j;
    }
  }
  const pairs: Array<[number, number]> = [];
  for (let i = aLo; i < aHi; i += 1) {
    const entry = seen.get(a[i]!)!;
    if (entry.inA === 1 && entry.inB === 1) pairs.push([i, entry.bIdx]);
  }
  if (pairs.length === 0) return pairs;
  // Longest increasing subsequence of new indexes, by patience sorting.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p += 1) {
    const value = pairs[p]![1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < value) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[p] = tails[lo - 1]!;
    tails[lo] = p;
  }
  budget.left -= pairs.length;
  const anchors: Array<[number, number]> = [];
  for (let p = tails[tails.length - 1]!; p !== -1; p = prev[p]!) anchors.push(pairs[p]!);
  return anchors.reverse();
}

type RangeTask = { aLo: number; aHi: number; bLo: number; bHi: number } | DiffOp;

/**
 * Diff `a[aLo..aHi)` against `b[bLo..bHi)`: trim, Myers, then patience anchors with the gaps
 * between them diffed the same way. An explicit stack keeps deep anchor chains off the call stack.
 */
function appendRangeDiff(
  ops: DiffOp[],
  a: readonly string[],
  b: readonly string[],
  budget: Budget,
): void {
  const stack: RangeTask[] = [{ aLo: 0, aHi: a.length, bLo: 0, bHi: b.length }];
  while (stack.length > 0) {
    const task = stack.pop()!;
    if ("op" in task) {
      ops.push(task);
      continue;
    }
    const { aLo, aHi, bLo, bHi } = task;
    let start = 0;
    while (aLo + start < aHi && bLo + start < bHi && a[aLo + start] === b[bLo + start]) start += 1;
    let end = 0;
    while (aHi - end > aLo + start && bHi - end > bLo + start && a[aHi - end - 1] === b[bHi - end - 1]) end += 1;
    budget.left -= start + end;
    for (let i = 0; i < start; i += 1) ops.push({ op: " ", line: a[aLo + i]! });
    // Pushed first, so it is emitted after everything in the middle.
    for (let i = aHi - 1; i >= aHi - end; i -= 1) stack.push({ op: " ", line: a[i]! });
    const midA = aLo + start;
    const midB = bLo + start;
    const n = aHi - end - midA;
    const m = bHi - end - midB;
    if (n === 0 || m === 0 || budget.left <= 0) {
      pushReplaced(ops, a, midA, midA + n, b, midB, midB + m);
      continue;
    }
    if (appendMyersDiff(ops, a, midA, n, b, midB, m, budget)) continue;
    const anchors = budget.left > 0 ? patienceAnchors(a, midA, midA + n, b, midB, midB + m, budget) : [];
    if (anchors.length === 0) {
      pushReplaced(ops, a, midA, midA + n, b, midB, midB + m);
      continue;
    }
    // Last gap first: the stack emits in reverse push order.
    let ai = midA + n;
    let bi = midB + m;
    for (let k = anchors.length - 1; k >= 0; k -= 1) {
      const [anchorA, anchorB] = anchors[k]!;
      stack.push({ aLo: anchorA + 1, aHi: ai, bLo: anchorB + 1, bHi: bi });
      stack.push({ op: " ", line: a[anchorA]! });
      ai = anchorA;
      bi = anchorB;
    }
    stack.push({ aLo: midA, aHi: ai, bLo: midB, bHi: bi });
  }
}

/**
 * Line diff of `oldText` → `newText`: common prefix/suffix trimmed, bounded Myers O(ND) on the
 * rest, and a patience fallback (lines unique on both sides as anchors) when Myers gives up.
 * The whole diff shares one work budget; past it, unresolved gaps show as replaced.
 */
export function diffLines(
  oldText: string | null,
  newText: string,
  options: { workBudget?: number } = {},
): DiffOp[] {
  const a = oldText === null ? [] : splitLines(oldText);
  const b = splitLines(newText);
  const ops: DiffOp[] = [];
  appendRangeDiff(ops, a, b, { left: options.workBudget ?? DEFAULT_WORK_BUDGET });
  return ops;
}

/** Count added and removed lines in a diff op list. */
export function computeDiffStats(ops: readonly DiffOp[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.op === "+") added += 1;
    else if (op.op === "-") removed += 1;
  }
  return { added, removed };
}

/**
 * Collapse long unchanged runs to `contextLines` of context.
 * Only unchanged lines are ever elided; every added or removed line stays visible.
 */
export function collapseDiffOps(
  ops: readonly DiffOp[],
  contextLines = 3,
): CollapsedDiffOp[] {
  const out: CollapsedDiffOp[] = [];
  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx]!;
    if (op.op !== " ") {
      out.push(op);
      idx += 1;
      continue;
    }
    let runEnd = idx;
    while (runEnd < ops.length && ops[runEnd]!.op === " ") {
      runEnd += 1;
    }
    const keepHead = idx === 0 ? 0 : contextLines;
    const keepTail = runEnd === ops.length ? 0 : contextLines;
    const runLength = runEnd - idx;
    if (runLength <= keepHead + keepTail + 1) {
      for (let k = idx; k < runEnd; k += 1) {
        out.push(ops[k]!);
      }
    } else {
      for (let k = idx; k < idx + keepHead; k += 1) {
        out.push(ops[k]!);
      }
      out.push({
        op: "…",
        line: `⋯ ${runLength - keepHead - keepTail} unchanged lines`,
      });
      for (let k = runEnd - keepTail; k < runEnd; k += 1) {
        out.push(ops[k]!);
      }
    }
    idx = runEnd;
  }
  return out;
}
