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

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function appendMyersDiff(
  ops: DiffOp[],
  a: readonly string[],
  b: readonly string[],
  start: number,
  n: number,
  m: number,
): void {
  if (n === 0) {
    for (let j = 0; j < m; j += 1) ops.push({ op: "+", line: b[start + j]! });
    return;
  }
  if (m === 0) {
    for (let i = 0; i < n; i += 1) ops.push({ op: "-", line: a[start + i]! });
    return;
  }

  const maxD = Math.min(n + m, MAX_MYERS_EDITS);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d += 1) {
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
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) {
      break;
    }
  }

  if (foundD === -1) {
    for (let i = 0; i < n; i += 1) ops.push({ op: "-", line: a[start + i]! });
    for (let j = 0; j < m; j += 1) ops.push({ op: "+", line: b[start + j]! });
    return;
  }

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
      revOps.push({ op: " ", line: a[start + x]! });
    }
    if (x === prevX) {
      y -= 1;
      revOps.push({ op: "+", line: b[start + y]! });
    } else {
      x -= 1;
      revOps.push({ op: "-", line: a[start + x]! });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    revOps.push({ op: " ", line: a[start + x]! });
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
}

/**
 * Line diff of `oldText` → `newText` (common prefix/suffix trimmed, Myers O(ND) on the rest).
 */
export function diffLines(oldText: string | null, newText: string): DiffOp[] {
  const a = oldText === null ? [] : splitLines(oldText);
  const b = splitLines(newText);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < start; i += 1) {
    ops.push({ op: " ", line: a[i]! });
  }
  appendMyersDiff(ops, a, b, start, endA - start, endB - start);
  for (let i = endA; i < a.length; i += 1) {
    ops.push({ op: " ", line: a[i]! });
  }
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
