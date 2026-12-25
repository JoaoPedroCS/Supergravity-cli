import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TEST_FILE_RE = /\.test\.tsx?$/;
const MIN_WEIGHT = 1;

export const DEFAULT_TEST_WEIGHTS = {
  "tests/e2e/cli-process.test.ts": 82_000,
  "tests/acp/subprocess-policy.test.ts": 71_000,
  "tests/e2e/tui-acp.test.tsx": 64_000,
  "tests/acp/protocol.test.ts": 40_000,
  "tests/ui/chat-stream.test.tsx": 30_000,
  "tests/ui/chrome-and-layout.test.tsx": 22_000,
  "tests/ui/pickers-and-modals.test.tsx": 20_000,
  "tests/ui/session-switcher.test.tsx": 10_000,
  "tests/ui/prompt-input.test.tsx": 8_000,
  "tests/input/workspace-and-util.test.ts": 6_000,
  "tests/store/persistence.test.ts": 3_000,
  "tests/store/session-store.test.ts": 2_000,
  "tests/ui/prompt-queue.test.tsx": 2_000,
  "tests/ui/slash-routing.test.ts": 2_000,
  "tests/ui/terminal-and-exit.test.tsx": 2_000,
  "tests/acp/quota.test.ts": 1_000,
  "tests/acp/wire-parsers.test.ts": 1_000,
  "tests/input/clipboard-images.test.ts": 1_000,
  "tests/store/acp-fixtures.test.ts": 1_000,
  "tests/store/local-stats.test.ts": 1_000,
};

export function getDefaultTestWeights(platform = process.platform) {
  if (platform === "win32") {
    return {
      ...DEFAULT_TEST_WEIGHTS,
      "tests/e2e/cli-process.test.ts": 25_000,
    };
  }
  return DEFAULT_TEST_WEIGHTS;
}

export function discoverTestFiles(rootDir = process.cwd()) {
  const testsRoot = path.join(rootDir, "tests");
  const entries = fs.readdirSync(testsRoot, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && TEST_FILE_RE.test(entry.name))
    .map((entry) => path.relative(rootDir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort((a, b) => a.localeCompare(b));
}

export function assignLptShards(items, totalShards) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new RangeError(`totalShards must be a positive integer (got ${totalShards})`);
  }
  const sorted = [...items].sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    return a.path.localeCompare(b.path);
  });
  const shards = Array.from({ length: totalShards }, () => ({ load: 0, files: [] }));
  for (const item of sorted) {
    let target = shards[0];
    for (let i = 1; i < shards.length; i += 1) {
      if (shards[i].load < target.load) {
        target = shards[i];
      }
    }
    const weight = Number.isFinite(item.weight) && item.weight > 0 ? item.weight : MIN_WEIGHT;
    target.load += weight;
    target.files.push(item.path);
  }
  return shards.map((shard) => shard.files);
}

export function parseShardArgs(argv) {
  let dryRun = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("-")) {
      return { ok: false, error: `Unknown option: ${arg}` };
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    return { ok: false, error: "Usage: node scripts/test-shard.mjs <shardIndex> <totalShards> [--dry-run]" };
  }
  const shardIndex = Number(positional[0]);
  const totalShards = Number(positional[1]);
  if (
    !Number.isInteger(totalShards) ||
    totalShards < 1 ||
    !Number.isInteger(shardIndex) ||
    shardIndex < 1 ||
    shardIndex > totalShards
  ) {
    return { ok: false, error: `Invalid shard ${positional[0]}/${positional[1]}` };
  }
  return { ok: true, shardIndex, totalShards, dryRun };
}

export function computeTestShards(
  totalShards,
  { rootDir = process.cwd(), platform = process.platform, weights = getDefaultTestWeights(platform) } = {},
) {
  const files = discoverTestFiles(rootDir);
  const weighted = files.map((relPath) => {
    const override = weights?.[relPath];
    const weight =
      typeof override === "number" && Number.isFinite(override) && override > 0
        ? override
        : fs.statSync(path.join(rootDir, relPath)).size;
    return { path: relPath, weight };
  });
  return assignLptShards(weighted, totalShards);
}

function main(argv) {
  const parsed = parseShardArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const shards = computeTestShards(parsed.totalShards);
  const files = shards[parsed.shardIndex - 1] ?? [];
  process.stderr.write(`test-shard ${parsed.shardIndex}/${parsed.totalShards}: ${files.length} file(s)\n`);
  if (parsed.dryRun) {
    process.stdout.write(`${JSON.stringify(files)}\n`);
    return 0;
  }
  if (files.length === 0) {
    return 0;
  }
  const vitestEntry = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  const res = spawnSync(process.execPath, [vitestEntry, "run", ...files], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.error) {
    process.stderr.write(`test-shard failed to launch vitest: ${res.error.message}\n`);
    return 1;
  }
  return res.status ?? 1;
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
