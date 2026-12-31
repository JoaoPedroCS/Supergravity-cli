const SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i;

export function parseSemver(version: string): [number, number, number] | null {
  const match = SEMVER_RE.exec(version.trim());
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
