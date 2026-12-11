import type { LoadSessionResponse, NewSessionResponse } from "@agentclientprotocol/sdk/unstable";
import { extractModelThoughtLevels } from "../domain/models.js";
import type { PermissionContent, SessionMetadata } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { stripTerminalControls } from "../util/terminal-text.js";

interface SessionSetupModels {
  currentModelId?: string;
  availableModels?: Array<{
    modelId: string;
    name: string;
    description?: string | null;
  }>;
}

type RawNewSessionResponse = NewSessionResponse & {
  models?: SessionSetupModels | null;
};

type RawLoadSessionResponse = LoadSessionResponse & {
  models?: SessionSetupModels | null;
};

export type RawSessionSetupResponse = RawNewSessionResponse | RawLoadSessionResponse;
export type { RawNewSessionResponse, RawLoadSessionResponse };

interface FlatOption {
  value: string;
  name: string;
  description: string | null;
}

type ConfigCategory = "mode" | "model" | "thought_level";

function flattenSelectOptions(raw: unknown): FlatOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: FlatOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (Array.isArray(item.options)) {
      result.push(...flattenSelectOptions(item.options));
      continue;
    }
    if (typeof item.value === "string" && typeof item.name === "string") {
      result.push({
        value: item.value,
        name: stripTerminalControls(item.name),
        description:
          typeof item.description === "string" ? stripTerminalControls(item.description) : null,
      });
    }
  }
  return result;
}

function resolveCategory(category: unknown, id: unknown): ConfigCategory | null {
  const cat = typeof category === "string" ? category : "";
  if (cat === "mode" || id === "mode") {
    return "mode";
  }
  if (cat === "model" || id === "model") {
    return "model";
  }
  if (cat === "thought_level" || id === "thought_level" || id === "thoughtLevel") {
    return "thought_level";
  }
  return null;
}

function applyValue(
  patch: Partial<SessionMetadata>,
  key: ConfigCategory,
  value: string,
  options: FlatOption[],
): void {
  if (key === "mode") {
    patch.modeId = value;
    if (options.length > 0) {
      patch.availableModes = options.map((o) => ({
        id: o.value,
        name: o.name,
        description: o.description,
      }));
    }
  } else if (key === "model") {
    patch.modelId = value;
    if (options.length > 0) {
      patch.availableModels = options.map((o) => ({
        modelId: o.value,
        name: o.name,
        description: o.description,
      }));
    }
  } else {
    patch.thoughtLevel = value;
    if (options.length > 0) {
      patch.availableThoughtLevels = options.map((o) => ({
        value: o.value,
        name: o.name,
        description: o.description,
      }));
    }
  }
}

/** Parses ACP `configOptions` into a metadata patch. */
export function parseSessionConfig(configOptions: unknown): Partial<SessionMetadata> {
  const patch: Partial<SessionMetadata> = {};
  if (!Array.isArray(configOptions)) {
    return patch;
  }
  let sawModel = false;
  let sawThoughtLevel = false;
  for (const opt of configOptions) {
    if (
      !isRecord(opt) ||
      typeof opt.currentValue !== "string" ||
      (typeof opt.type === "string" && opt.type !== "select")
    ) {
      continue;
    }
    const key = resolveCategory(opt.category, opt.id);
    if (key === null) {
      continue;
    }
    if (key === "model") {
      sawModel = true;
    } else if (key === "thought_level") {
      sawThoughtLevel = true;
    }
    applyValue(patch, key, opt.currentValue, flattenSelectOptions(opt.options));
  }
  if (sawModel && !sawThoughtLevel) {
    patch.thoughtLevel = "";
    patch.availableThoughtLevels = [];
  }
  return patch;
}

/** Maps a single `configId`/`value` pair through the same category resolver. */
export function parseSingleConfigValue(
  configId: string,
  value: string,
): Partial<SessionMetadata> {
  const patch: Partial<SessionMetadata> = {};
  const key = resolveCategory(undefined, configId);
  if (key !== null) {
    applyValue(patch, key, value, []);
  }
  return patch;
}

/** Parses wire-format `config_option_update` payloads (`configOptions`, `configId`/`value`, and top-level aliases). */
export function parseConfigUpdate(u: Record<string, unknown>): Partial<SessionMetadata> {
  const patch = parseSessionConfig(u.configOptions);
  if (typeof u.configId === "string" && typeof u.value === "string") {
    Object.assign(patch, parseSingleConfigValue(u.configId, u.value));
  }
  if (typeof u.modeId === "string") {
    patch.modeId = u.modeId;
  } else if (typeof u.currentModeId === "string") {
    patch.modeId = u.currentModeId;
  }
  if (typeof u.modelId === "string") {
    patch.modelId = u.modelId;
  } else if (typeof u.currentModelId === "string") {
    patch.modelId = u.currentModelId;
  }
  if (typeof u.thoughtLevel === "string") {
    patch.thoughtLevel = u.thoughtLevel;
  }
  return patch;
}

/** Extracts mode ID from a `current_mode_update` wire payload (`currentModeId` or `modeId`). */
export function parseModeUpdate(u: Record<string, unknown>): string | undefined {
  if (typeof u.currentModeId === "string") return u.currentModeId;
  if (typeof u.modeId === "string") return u.modeId;
  return undefined;
}

export function extractSessionMetadata(
  response: RawSessionSetupResponse,
  base?: Partial<SessionMetadata>,
): SessionMetadata {
  const metadata: SessionMetadata = {
    modelId: base?.modelId ?? "",
    availableModels: base?.availableModels ?? [],
    modeId: base?.modeId ?? "",
    availableModes: base?.availableModes ?? [],
    thoughtLevel: base?.thoughtLevel ?? "",
    availableThoughtLevels: base?.availableThoughtLevels ?? [],
    ...(base?.modelThoughtLevels ? { modelThoughtLevels: base.modelThoughtLevels } : {}),
  };

  const fromConfig = parseSessionConfig(response.configOptions);

  if (response.modes) {
    if (fromConfig.modeId === undefined && typeof response.modes.currentModeId === "string") {
      metadata.modeId = response.modes.currentModeId;
    }
    if (fromConfig.availableModes === undefined && Array.isArray(response.modes.availableModes)) {
      metadata.availableModes = response.modes.availableModes.map((mode) => ({
        id: mode.id,
        name: stripTerminalControls(mode.name),
        description: mode.description != null ? stripTerminalControls(mode.description) : null,
      }));
    }
  }

  let rawAvailableModels: Array<{ modelId: string }> | null = null;
  if (response.models) {
    if (fromConfig.modelId === undefined && typeof response.models.currentModelId === "string") {
      metadata.modelId = response.models.currentModelId;
    }
    if (Array.isArray(response.models.availableModels)) {
      rawAvailableModels = response.models.availableModels;
      if (fromConfig.availableModels === undefined) {
        metadata.availableModels = response.models.availableModels.map((model) => ({
          modelId: model.modelId,
          name: stripTerminalControls(model.name),
          description: model.description != null ? stripTerminalControls(model.description) : null,
        }));
      }
    }
  }

  Object.assign(metadata, fromConfig);

  if (rawAvailableModels && fromConfig.availableModels) {
    metadata.modelThoughtLevels = extractModelThoughtLevels(
      rawAvailableModels,
      fromConfig.availableModels.map((m) => m.modelId),
    );
  }

  return metadata;
}

/**
 * Normalize ACP `toolCall.content` into text blocks and diffs for the permission modal.
 */
export function normalizePermissionContent(raw: unknown): PermissionContent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: PermissionContent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
      result.push({
        kind: "diff",
        path: item.path,
        oldText: typeof item.oldText === "string" ? item.oldText : null,
        newText: item.newText,
      });
    } else if (
      item.type === "content" &&
      isRecord(item.content) &&
      item.content.type === "text" &&
      typeof item.content.text === "string"
    ) {
      result.push({ kind: "text", text: item.content.text });
    }
  }
  return result;
}
