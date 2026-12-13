export function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(version.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! !== pb[i]!) {
      return pa[i]! - pb[i]!;
    }
  }
  return 0;
}

/**
 * Extract the CLI's own version from help/version text. Only a number labelled
 * as the version (`agy 1.5.22`, `Antigravity CLI v1.5.22`, `version: 1.5.22`)
 * counts, so unrelated numbers in help text (protocol or example versions) are ignored.
 */
export function extractVersion(text: string): string | undefined {
  const banner =
    /^[ \t]*(?:agy|antigravity(?:[ -]cli)?)\b[ \t]*(?:version\b[ \t]*)?[:=]?[ \t]*v?(\d+\.\d+\.\d+)\b/im.exec(text);
  if (banner) return banner[1];

  const first = text
    .split(/\r?\n/)
    .find((line) => line.trim() !== "")
    ?.trim();
  return first ? /^(?:version\b\s*[:=]?\s*)?v?(\d+\.\d+\.\d+)$/i.exec(first)?.[1] : undefined;
}
