const NUMERIC_ID = "(?:0|[1-9]\\d*)";
const PRERELEASE_ID = `(?:${NUMERIC_ID}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER_RE = new RegExp(
  `^v?(${NUMERIC_ID})\\.(${NUMERIC_ID})\\.(${NUMERIC_ID})(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
  "i",
);
const DIGITS_ONLY_RE = /^\d+$/;

interface ParsedSemver {
  core: [number, number, number];
  prerelease: string[];
}

function parseSemverParts(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    return null;
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    const idA = a[i]!;
    const idB = b[i]!;
    if (idA === idB) continue;
    const numA = DIGITS_ONLY_RE.test(idA);
    const numB = DIGITS_ONLY_RE.test(idB);
    if (numA && numB) {
      return idA.length !== idB.length ? idA.length - idB.length : idA < idB ? -1 : 1;
    }
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return a.length - b.length;
}

export function parseSemver(version: string): [number, number, number] | null {
  return parseSemverParts(version)?.core ?? null;
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) {
      return pa.core[i]! - pb.core[i]!;
    }
  }
  return comparePrerelease(pa.prerelease, pb.prerelease);
}

const BANNER_LINE_RE = /^[ \t]*(?:agy|antigravity(?:[ -]cli)?)\b[ \t]*(?:version\b[ \t]*)?[:=]?[ \t]*(\S+)/i;
const FIRST_LINE_RE = /^(?:version\b\s*[:=]?\s*)?(\S+)$/i;

function normalizeExtractedVersion(token: string): string | undefined {
  return parseSemverParts(token) ? token.replace(/^v/i, "") : undefined;
}

export function extractVersion(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const match = BANNER_LINE_RE.exec(line);
    if (!match) continue;
    const version = normalizeExtractedVersion(match[1]!);
    if (version) return version;
  }

  const first = lines.find((line) => line.trim() !== "")?.trim();
  const firstMatch = first ? FIRST_LINE_RE.exec(first) : null;
  return firstMatch ? normalizeExtractedVersion(firstMatch[1]!) : undefined;
}
