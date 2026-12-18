import { extractSessionMetadata, type RawNewSessionResponse } from "../../src/acp/session-config.js";
import { compareCatalog, isOrchestratorModel } from "../../src/domain/models.js";
import { AGY_BUILTIN_COMMANDS, LOCAL_SLASH_COMMANDS } from "../../src/ui/slash-commands.js";
import { isRecord } from "../../src/util/guards.js";
import capture from "../../tests/fixtures/acp/fork-and-resume.json" with { type: "json" };

const baseline = {
  version: "1.5.25",
  source: "docs/PROJECT_SCOPE.md#verified-agy-baseline-1525-and-its-traps",
  modes: ["default", "accept-edits", "auto", "plan"],
  efforts: ["low", "medium", "high", "xhigh"],
};

function difference(actual: Iterable<string>, reference: Iterable<string>) {
  const found = new Set(actual);
  const expected = new Set(reference);
  return {
    added: [...found].filter((name) => !expected.has(name)).sort(),
    missing: [...expected].filter((name) => !found.has(name)).sort(),
  };
}

function capabilities(raw: unknown) {
  const flags = new Map<string, boolean>();
  if (!isRecord(raw) || !isRecord(raw.agentCapabilities)) return flags;
  const caps = raw.agentCapabilities;
  for (const [name, value] of Object.entries(caps)) {
    if (name === "_meta" || name === "load_session" || name === "session_capabilities") continue;
    if (!/^[a-zA-Z][\w-]{0,79}$/.test(name)) continue;
    if (isRecord(value) && ["sessionCapabilities", "promptCapabilities", "auth"].includes(name)) {
      for (const [key, flag] of Object.entries(value)) {
        if (/^[a-zA-Z][\w-]{0,79}$/.test(key)) flags.set(`${name}.${key}`, flag === true || isRecord(flag));
      }
    } else {
      flags.set(name, value === true || isRecord(value));
    }
  }
  const meta = caps._meta;
  if (isRecord(meta) && isRecord(meta.antigravity) && "tier" in meta.antigravity) {
    flags.set("_meta.antigravity.tier", meta.antigravity.tier === true);
  }
  return flags;
}

function identifier(value: string): string {
  if (!/^[\w.-]{1,128}$/.test(value)) throw new Error("Invalid advertisement");
  return value;
}

export function compareAgyBaseline(init: unknown, session: RawNewSessionResponse) {
  const expected = capabilities(capture.initialize);
  const actual = capabilities(init);
  const metadata = extractSessionMetadata(session);
  const preset = isOrchestratorModel(metadata.modelId);
  const options = session.configOptions?.map((option) => identifier(option.id)) ?? [];
  return {
    baseline: baseline.version,
    source: baseline.source,
    capabilities: {
      ...difference(actual.keys(), expected.keys()),
      changed: [...expected]
        .filter(([name, value]) => actual.has(name) && actual.get(name) !== value)
        .map(([name]) => name)
        .sort(),
    },
    settings: {
      options: difference(options, preset ? ["model", "mode"] : ["model", "mode", "thought_level"]),
      modes: difference(
        metadata.availableModes.map((mode) => identifier(mode.id)),
        baseline.modes,
      ),
      efforts: difference(
        metadata.availableThoughtLevels.map((level) => identifier(level.value)),
        preset ? [] : baseline.efforts,
      ),
    },
    catalog: compareCatalog(metadata.availableModels.map((model) => identifier(model.modelId))),
  };
}

export function compareCommands(raw: unknown) {
  if (!Array.isArray(raw)) return null;
  const names = new Set<string>();
  for (const command of raw) {
    if (!isRecord(command) || typeof command.name !== "string" || typeof command.description !== "string") return null;
    const name = command.name.toLowerCase();
    if (!/^[\w.:-]{1,128}$/.test(name)) return null;
    names.add(name);
  }
  return {
    reference: "AGY_BUILTIN_COMMANDS",
    ...difference(names, AGY_BUILTIN_COMMANDS),
    collisions: LOCAL_SLASH_COMMANDS.map((cmd) => cmd.name)
      .filter((name) => names.has(name))
      .sort(),
  };
}
