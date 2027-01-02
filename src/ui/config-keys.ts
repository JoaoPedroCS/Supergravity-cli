import { VALID_EFFORT_LEVELS } from "../domain/models.js";

export type OrchestratorConfigKey =
  | "orchestrator.enabled"
  | "orchestrator.maxParallel"
  | "orchestrator.planner.model"
  | "orchestrator.planner.effort"
  | "orchestrator.builder.model"
  | "orchestrator.builder.effort"
  | "orchestrator.builderIdleTtlSeconds"
  | "orchestrator.plannerCacheKeepalive.enabled";

export type ConfigKey = "theme" | "colorblind" | "sharedCheckoutWarning" | "fileCheckpoints" | OrchestratorConfigKey;

export const CONFIG_KEY_ALIASES: Readonly<Record<string, ConfigKey>> = {
  theme: "theme",
  colorblind: "colorblind",
  sharedCheckoutWarning: "sharedCheckoutWarning",
  fileCheckpoints: "fileCheckpoints",
  "orchestrator.enabled": "orchestrator.enabled",
  "orchestrator.maxParallel": "orchestrator.maxParallel",
  "subagents.maxParallel": "orchestrator.maxParallel",
  "orchestrator.planner.model": "orchestrator.planner.model",
  "orchestrator.planner.effort": "orchestrator.planner.effort",
  "orchestrator.builder.model": "orchestrator.builder.model",
  "orchestrator.builder.effort": "orchestrator.builder.effort",
  "orchestrator.builderIdleTtlSeconds": "orchestrator.builderIdleTtlSeconds",
  "orchestrator.plannerCacheKeepalive.enabled": "orchestrator.plannerCacheKeepalive.enabled",
};

export interface ConfigOption {
  readonly value: string;
  readonly description: string;
}

export const CONFIG_KEY_OPTIONS: readonly ConfigOption[] = [
  { value: "theme", description: "UI theme (auto | dark | light)" },
  { value: "colorblind", description: "Colorblind-safe palette (true | false)" },
  { value: "sharedCheckoutWarning", description: "Warn when sessions share a Git checkout (true | false)" },
  { value: "fileCheckpoints", description: "Capture local file checkpoints before turns for /restore (true | false)" },
  { value: "orchestrator.enabled", description: "Enable custom orchestrator (true | false)" },
  { value: "orchestrator.maxParallel", description: "Max parallel orchestrator builders (integer >= 1)" },
  { value: "subagents.maxParallel", description: "Alias for orchestrator.maxParallel (integer >= 1)" },
  { value: "orchestrator.planner.model", description: "Planner model override (model id | default)" },
  { value: "orchestrator.planner.effort", description: "Planner effort level (low | medium | high | xhigh | default)" },
  { value: "orchestrator.builder.model", description: "Builder model override (model id | default)" },
  { value: "orchestrator.builder.effort", description: "Builder effort level (low | medium | high | xhigh | default)" },
  { value: "orchestrator.builderIdleTtlSeconds", description: "Idle builder TTL in seconds (integer >= 60)" },
  { value: "orchestrator.plannerCacheKeepalive.enabled", description: "Enable planner cache keepalive (true | false)" },
];

const THEME_OPTIONS: readonly ConfigOption[] = [
  { value: "auto", description: "Detect terminal background automatically" },
  { value: "dark", description: "Dark terminal palette" },
  { value: "light", description: "Light terminal palette" },
];

const BOOLEAN_OPTIONS: readonly ConfigOption[] = [
  { value: "true", description: "Enable" },
  { value: "false", description: "Disable" },
  { value: "on", description: "Enable" },
  { value: "off", description: "Disable" },
];

const RESET_OPTIONS: readonly ConfigOption[] = [
  { value: "default", description: "Clear override and use default" },
  { value: "unset", description: "Clear override and use default" },
  { value: "none", description: "Clear override and use default" },
];

const EFFORT_OPTIONS: readonly ConfigOption[] = [
  ...VALID_EFFORT_LEVELS.map((level) => ({ value: level, description: `Set effort level to ${level}` })),
  ...RESET_OPTIONS,
];

export function resolveConfigKey(rawKey: string): ConfigKey | undefined {
  return Object.hasOwn(CONFIG_KEY_ALIASES, rawKey) ? CONFIG_KEY_ALIASES[rawKey] : undefined;
}

export function isFreeFormConfigKey(rawKey: string): boolean {
  const key = resolveConfigKey(rawKey);
  return key === "orchestrator.planner.model" || key === "orchestrator.builder.model";
}

export function getConfigValueCompletions(rawKey: string): readonly ConfigOption[] {
  const key = resolveConfigKey(rawKey);
  if (!key) return [];
  switch (key) {
    case "theme":
      return THEME_OPTIONS;
    case "colorblind":
    case "sharedCheckoutWarning":
    case "fileCheckpoints":
    case "orchestrator.enabled":
    case "orchestrator.plannerCacheKeepalive.enabled":
      return BOOLEAN_OPTIONS;
    case "orchestrator.planner.effort":
    case "orchestrator.builder.effort":
      return EFFORT_OPTIONS;
    case "orchestrator.planner.model":
    case "orchestrator.builder.model":
      return RESET_OPTIONS;
    case "orchestrator.maxParallel":
    case "orchestrator.builderIdleTtlSeconds":
      return [];
  }
}
