/**
 * Pick the first layout candidate whose measured height fits `budget` rows.
 *
 * - `budget` undefined or non-finite: the first (full) candidate.
 * - Nothing fits: the last (tightest) candidate.
 */
export function fitLayout<L>(
  candidates: readonly L[],
  measureRows: (layout: L) => number,
  budget: number | undefined,
): L {
  if (budget === undefined || !Number.isFinite(budget)) {
    return candidates[0]!;
  }
  const limit = Math.max(1, Math.floor(budget));
  return (
    candidates.find((candidate) => measureRows(candidate) <= limit) ??
    candidates[candidates.length - 1]!
  );
}
