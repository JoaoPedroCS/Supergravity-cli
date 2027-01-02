import { stripTerminalControls } from "../../util/terminal-text.js";
import { writeTranscript } from "../../store/transcript-export.js";
import path from "node:path";
import { LOGGED_OUT_MESSAGE, LOGOUT_UNSUPPORTED_MESSAGE } from "../../acp/agent-info.js";
import type { QuotaManager } from "../../acp/quota.js";
import { isValidInstanceName, type RemoteControl, type RemoteControlStatus } from "../../acp/remote-control.js";
import { parseAbsolutePath, type AbsolutePath, type SessionId, type WorkspaceRoot } from "../../domain/ids.js";
import { baseModelId, isOrchestratorModel, isValidEffortLevel, VALID_EFFORT_LEVELS } from "../../domain/models.js";
import { type DoctorReport, formatDoctorReport, formatDoctorSummary, runDoctor } from "../../engine/doctor.js";
import { writeClipboardText as defaultWriteClipboardText } from "../../input/clipboard.js";
import {
  type ChatDetail,
  type LocalConfig,
  type LocalConfigPatch,
  type OrchestratorConfigPatch,
  resolveOrchestratorConfig,
  type ThemePreference,
} from "../../store/local-config.js";
import type { SessionStore } from "../../store/session-store.js";
import { isSessionTurnRunning } from "../../store/session-transitions.js";
import type { SessionState } from "../../types/acp.js";
import { fileExistsSync, isDirectorySync } from "../../util/file-system.js";
import { errorMessage } from "../../util/guards.js";
import { parseAddDirArg, resolveUserPath } from "../../util/workspace-path.js";
import type { AcpClientLike } from "../App.js";
import { type ConfigKey, type OrchestratorConfigKey, resolveConfigKey } from "../config-keys.js";
import { type ClipboardTextWriter, copyNotice, extractCopyTargets } from "../copy-targets.js";
import { createSessionWithDefaults, type NewSessionDefaults, resetCurrentSessionInPlace } from "../new-session.js";
import { buildScrollbackText } from "../scrollback.js";
import { normalizeSessionColor, SESSION_ACCENT_COLORS } from "../session-colors.js";
import {
  AGY_BUILTIN_COMMANDS,
  isAdvertisedCommand,
  LOCAL_SLASH_COMMANDS,
  type ParsedSlashCommand,
  type PickerKind,
} from "../slash-commands.js";
import { pickViewTarget, transcriptToolRowWidth } from "../tool-call-view.js";
import { reviewHandler } from "./review-command.js";
import type { Overlay } from "./overlay.js";

export interface SlashContext {
  isMounted?: () => boolean;
  appendText?: (text: string) => boolean;
  session: SessionState;
  store: SessionStore;
  client: AcpClientLike;
  quotaManager?: QuotaManager;
  remoteControl?: RemoteControl;
  workspaceRoot: WorkspaceRoot;
  launchFolder?: AbsolutePath;
  openOverlay(o: Overlay): void;
  setBannerError(msg: string | null): void;
  setQuotaEnabled(enabled: boolean): void;
  toggleChatDetail(explicit?: ChatDetail): ChatDetail;
  showStatusNotice(message: string): void;
  writeClipboardText?: ClipboardTextWriter;
  openScrollback?: (text: string) => void;
  runDoctor?: () => Promise<DoctorReport>;
  readOverlayKind?: () => Overlay["kind"] | null;
  newSessionDefaults?: NewSessionDefaults | null;
  sendInitPrompt(): void;
  restartBackend(): void;
  agentsFileExists?: () => boolean;
  onRemovePersistedSession?: (sessionId: SessionId) => void;
  localConfig?: LocalConfig;
  updateConfig?: (patch: LocalConfigPatch) => void;
  transcriptView?: {
    columns: number;
    contentWidth?: () => number;
    expanded: boolean;
    find?: (query: string) => void;
    overrides?: ReadonlyMap<string, boolean>;
  };
}

export type SlashHandler = (ctx: SlashContext, args: string) => void;

export type SessionlessSlashContext = Omit<SlashContext, "session"> & {
  session: SessionState | null;
};

export type SessionlessSlashHandler = (ctx: SessionlessSlashContext, args: string) => void;

type ResumeContext = Pick<SlashContext, "openOverlay" | "setBannerError">;

export function openResumeOverlay(ctx: ResumeContext, args: string): void {
  const filter = args.trim() || undefined;
  ctx.setBannerError(null);
  ctx.openOverlay({
    kind: "sessions",
    focus: "resume",
    ...(filter ? { resumeFilter: filter } : {}),
  });
}

function openPicker(picker: PickerKind): SlashHandler {
  return (ctx) => ctx.openOverlay({ kind: "picker", picker });
}

const startFreshSession: SessionlessSlashHandler = (ctx) => {
  void createSessionWithDefaults(
    ctx.client,
    ctx.store,
    ctx.session?.cwd || ctx.launchFolder || ctx.workspaceRoot,
    ctx.newSessionDefaults ?? null,
  )
    .then(({ sessionId, warnings }) => {
      ctx.store.setActiveSession(sessionId);
      if (warnings.length > 0) {
        ctx.setBannerError(warnings.join(" · "));
      }
    })
    .catch((error) => {
      ctx.setBannerError(`Failed to create session: ${errorMessage(error)}`);
    });
};

const clearCurrentSession: SessionlessSlashHandler = (ctx, args) => {
  if (!ctx.session) {
    startFreshSession(ctx, args);
    return;
  }
  void resetCurrentSessionInPlace(ctx.client, ctx.store, ctx.session, ctx.onRemovePersistedSession)
    .then(({ warnings }) => {
      if (warnings.length > 0) {
        ctx.setBannerError(warnings.join(" · "));
      }
    })
    .catch((error) => {
      ctx.setBannerError(`Failed to reset session: ${errorMessage(error)}`);
    });
};

function openUsage(ctx: SessionlessSlashContext): void {
  ctx.openOverlay({ kind: "settings", tab: "usage" });
}

const quotaHandler: SessionlessSlashHandler = (ctx, args) => {
  const { quotaManager } = ctx;
  const sub = args.trim().toLowerCase();
  if (sub === "") {
    if (quotaManager) {
      const current = quotaManager.getState();
      if (current.enabled && !current.snapshot) {
        void quotaManager.refresh().catch(() => {});
      }
    }
    openUsage(ctx);
  } else if (sub === "refresh") {
    void quotaManager?.refresh({ force: true }).catch(() => {});
    openUsage(ctx);
  } else if (sub === "on") {
    ctx.setQuotaEnabled(true);
    void quotaManager?.refresh({ force: true }).catch(() => {});
    openUsage(ctx);
  } else if (sub === "off") {
    ctx.setQuotaEnabled(false);
    openUsage(ctx);
  } else {
    ctx.setBannerError("Usage: /quota [refresh|on|off]");
  }
};

const renameHandler: SlashHandler = (ctx, args) => {
  const { store, session } = ctx;
  const nextTitle = args.replace(/[\r\n]+/g, " ").trim();
  if (!nextTitle) {
    store.appendSystemMessage(session.sessionId, "Usage: /rename <name>");
    return;
  }
  try {
    store.setSessionLocalTitle(session.sessionId, nextTitle);
    ctx.showStatusNotice(`Renamed session to "${nextTitle}"`);
  } catch (error) {
    ctx.setBannerError(`Failed to save session title: ${errorMessage(error)}`);
  }
};

const colorHandler: SlashHandler = (ctx, args) => {
  const { store, session } = ctx;
  const rawArg = args.trim();
  if (!rawArg) {
    ctx.openOverlay({ kind: "picker", picker: "color" });
    return;
  }
  const normalized = normalizeSessionColor(rawArg);
  if (normalized === null) {
    const available = ["default", ...SESSION_ACCENT_COLORS].join(", ");
    store.appendSystemMessage(session.sessionId, `Unknown color "${rawArg}". Available: ${available}.`);
    return;
  }
  try {
    if (normalized === "default") {
      store.setSessionLocalColor(session.sessionId, undefined);
      ctx.showStatusNotice("Session color reset to default");
    } else {
      store.setSessionLocalColor(session.sessionId, normalized);
      ctx.showStatusNotice(`Session color set to ${normalized}`);
    }
  } catch (error) {
    ctx.setBannerError(`Failed to save session color: ${errorMessage(error)}`);
  }
};

const reloadHandler: SlashHandler = (ctx) => {
  ctx.client.reloadSession(ctx.session.sessionId).catch((error) => {
    ctx.setBannerError(errorMessage(error));
  });
};

const forkHandler: SlashHandler = (ctx) => {
  const initiatingSessionId = ctx.session.sessionId;
  ctx.setBannerError(null);
  ctx.client
    .forkSession(initiatingSessionId)
    .then((newId) => {
      if (ctx.store.getActiveSessionId() === initiatingSessionId) {
        ctx.store.setActiveSession(newId);
      }
    })
    .catch((error) => {
      if (ctx.store.getActiveSessionId() === initiatingSessionId) {
        ctx.setBannerError(errorMessage(error));
      }
    });
};

const addDirHandler: SlashHandler = (ctx, args) => {
  const { store, session } = ctx;
  const raw = parseAddDirArg(args);
  if (!raw) {
    store.appendSystemMessage(session.sessionId, "Usage: /add-dir <path>");
    return;
  }
  const abs = parseAbsolutePath(resolveUserPath(raw, session.cwd || ctx.launchFolder || ctx.workspaceRoot));
  if (abs === null || !isDirectorySync(abs)) {
    store.appendSystemMessage(session.sessionId, `Not a directory: ${raw}`);
    return;
  }
  if ((session.additionalDirectories ?? []).includes(abs)) {
    store.appendSystemMessage(session.sessionId, "Already added");
    return;
  }
  ctx.setBannerError(null);
  ctx.client
    .addDirectory(session.sessionId, abs)
    .then(() => store.appendSystemMessage(session.sessionId, `Added folder: ${abs}`))
    .catch((error) => ctx.setBannerError(errorMessage(error)));
};

const logoutHandler: SessionlessSlashHandler = (ctx) => {
  if (!ctx.store.getAgentInfo()?.canLogout) {
    ctx.setBannerError(LOGOUT_UNSUPPORTED_MESSAGE);
    return;
  }
  if (ctx.client.isLoggedOut?.()) {
    ctx.setBannerError(LOGGED_OUT_MESSAGE);
    return;
  }
  ctx.setBannerError(null);
  ctx.openOverlay({ kind: "logout" });
};

const REMOTE_USAGE = "Usage: /remote-control [start|status|stop] [--name <name>] [--session]";

export function formatRemoteControlStatus(status: RemoteControlStatus): string {
  return `Remote control: ${status.state}${status.instanceName ? ` (instance ${status.instanceName})` : ""}`;
}

const remoteControlHandler: SessionlessSlashHandler = (ctx, args) => {
  const tokens = Array.from(args.trim().matchAll(/"([^"]*)"|'([^']*)'|\S+/g), (m) => m[1] ?? m[2] ?? m[0]);
  const sub = tokens[0] && !tokens[0].startsWith("-") ? tokens.shift()!.toLowerCase() : "status";
  let name: string | undefined;
  let session = false;
  let valid = sub === "start" || sub === "status" || sub === "stop";
  while (valid && tokens.length > 0) {
    const flag = tokens.shift();
    if (flag === "--session" && sub === "start") session = true;
    else if (flag === "--name" && sub === "start" && tokens[0] && !tokens[0].startsWith("-")) {
      name = tokens.shift();
    } else valid = false;
  }
  if (!valid) {
    ctx.setBannerError(REMOTE_USAGE);
    return;
  }
  if (name !== undefined && !isValidInstanceName(name)) {
    ctx.setBannerError("Invalid --name: use 1-64 letters, digits, '.', '_' or '-' (no spaces or other symbols)");
    return;
  }
  const rc = ctx.remoteControl;
  if (!rc) {
    ctx.setBannerError("Remote control is unavailable");
    return;
  }
  ctx.setBannerError(null);
  const sessionId = ctx.session?.sessionId ?? null;
  const result =
    sub === "start"
      ? rc.start({ ...(name ? { name } : {}), ...(session ? { session } : {}) })
      : sub === "stop"
        ? rc.stop()
        : rc.status();
  result
    .then((status) => {
      const msg = formatRemoteControlStatus(status);
      if (sessionId) {
        ctx.store.appendSystemMessage(sessionId, msg);
      } else {
        ctx.showStatusNotice(msg);
      }
    })
    .catch((error) => ctx.setBannerError(errorMessage(error)));
};

const focusHandler: SlashHandler = (ctx, args) => {
  const raw = args.trim().toLowerCase();
  let explicit: ChatDetail | undefined;
  if (raw.length > 0) {
    if (raw === "minimal" || raw === "focused") explicit = "minimal";
    else if (raw === "balanced") explicit = "balanced";
    else if (raw === "detailed") explicit = "detailed";
    else {
      ctx.setBannerError("Usage: /focus [minimal|balanced|detailed]");
      return;
    }
  }
  const next = ctx.toggleChatDetail(explicit);
  ctx.showStatusNotice(`Chat detail: ${next} (Ctrl+O to expand)`);
};

const copyHandler: SlashHandler = (ctx) => {
  const targets = extractCopyTargets(ctx.session.entries);
  if (targets.length === 0) {
    ctx.showStatusNotice("Nothing to copy yet");
    return;
  }
  if (targets.length === 1) {
    const write = ctx.writeClipboardText ?? defaultWriteClipboardText;
    void write(targets[0]!.text)
      .then((osc52Only) => ctx.showStatusNotice(copyNotice(osc52Only, "Copied to clipboard")))
      .catch((error) => ctx.setBannerError(errorMessage(error)));
    return;
  }
  ctx.openOverlay({ kind: "copy", targets });
};

const planHandler: SlashHandler = (ctx) => {
  const hasPlan = (ctx.session.availableModes ?? []).some((m) => m.id === "plan");
  if (!hasPlan) {
    ctx.setBannerError("Plan mode isn't available in this session");
    return;
  }
  ctx.setBannerError(null);
  ctx.client
    .setConfigOption(ctx.session.sessionId, "mode", "plan")
    .catch((error) => ctx.setBannerError(errorMessage(error)));
};

const initHandler: SlashHandler = (ctx) => {
  if (isSessionTurnRunning(ctx.session.status)) {
    ctx.setBannerError("Wait for the turn to finish before /init");
    return;
  }
  const hasAgentsFile = ctx.agentsFileExists
    ? ctx.agentsFileExists()
    : [ctx.session.cwd, ctx.workspaceRoot].some((dir) => dir && fileExistsSync(path.join(dir, "AGENTS.md")));
  if (hasAgentsFile) {
    ctx.openOverlay({ kind: "init_confirm" });
    return;
  }
  ctx.sendInitPrompt();
};

const pickerHandlers: Record<string, SlashHandler> = {};
for (const cmd of LOCAL_SLASH_COMMANDS) {
  if (cmd.pickerKind) {
    pickerHandlers[cmd.name] = openPicker(cmd.pickerKind);
  }
}

const helpHandler: SessionlessSlashHandler = (ctx) => {
  ctx.openOverlay({ kind: "help" });
};

const CONFIG_USAGE = "Usage: /config [get <key> | set <key> <value>]";

function parseConfigBoolean(raw: string): boolean | undefined {
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "on") return true;
  if (lower === "false" || lower === "off") return false;
  return undefined;
}

function parseConfigTheme(raw: string): ThemePreference | undefined {
  const lower = raw.toLowerCase();
  if (lower === "auto" || lower === "dark" || lower === "light") return lower;
  return undefined;
}

function parseConfigInt(raw: string, min: number): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
}

function isClearToken(raw: string): boolean {
  const lower = raw.toLowerCase();
  return lower === "default" || lower === "unset" || lower === "none";
}

function formatConfigValue(localConfig: LocalConfig | undefined, key: ConfigKey): string {
  if (key === "theme") return localConfig?.theme ?? "auto";
  if (key === "colorblind") return String(localConfig?.colorblind ?? false);
  if (key === "sharedCheckoutWarning") return String(localConfig?.sharedCheckoutWarning ?? true);
  if (key === "fileCheckpoints") return String(localConfig?.fileCheckpoints ?? false);
  const orch = resolveOrchestratorConfig(localConfig ?? {});
  switch (key) {
    case "orchestrator.enabled":
      return String(orch.enabled);
    case "orchestrator.maxParallel":
      return String(orch.maxParallel);
    case "orchestrator.planner.model":
      return orch.planner.model ?? "(default)";
    case "orchestrator.planner.effort":
      return orch.planner.effort ?? "(default)";
    case "orchestrator.builder.model":
      return orch.builder.model ?? "(default)";
    case "orchestrator.builder.effort":
      return orch.builder.effort ?? "(default)";
    case "orchestrator.builderIdleTtlSeconds":
      return String(orch.builderIdleTtlSeconds);
    case "orchestrator.plannerCacheKeepalive.enabled":
      return String(orch.plannerCacheKeepalive.enabled);
  }
}

function parseOrchestratorSetPatch(
  key: OrchestratorConfigKey,
  rawValue: string,
  availableModelIds?: readonly string[],
): { patch: OrchestratorConfigPatch; formatted: string; note?: string } | { error: string } {
  switch (key) {
    case "orchestrator.enabled": {
      const val = parseConfigBoolean(rawValue);
      if (val === undefined) return { error: `${key} expects true|false|on|off` };
      return { patch: { enabled: val }, formatted: String(val) };
    }
    case "orchestrator.maxParallel": {
      const val = parseConfigInt(rawValue, 1);
      if (val === undefined) return { error: `${key} expects an integer >= 1` };
      return { patch: { maxParallel: val }, formatted: String(val) };
    }
    case "orchestrator.builderIdleTtlSeconds": {
      const val = parseConfigInt(rawValue, 60);
      if (val === undefined) return { error: `${key} expects an integer >= 60` };
      return { patch: { builderIdleTtlSeconds: val }, formatted: String(val) };
    }
    case "orchestrator.plannerCacheKeepalive.enabled": {
      const val = parseConfigBoolean(rawValue);
      if (val === undefined) return { error: `${key} expects true|false|on|off` };
      return { patch: { plannerCacheKeepalive: { enabled: val } }, formatted: String(val) };
    }
    case "orchestrator.planner.model":
    case "orchestrator.builder.model": {
      const role = key === "orchestrator.planner.model" ? "planner" : "builder";
      const val = isClearToken(rawValue) ? undefined : rawValue;
      if (val !== undefined) {
        if (/\s/.test(val)) return { error: `${key} expects a single model id` };
        if (role === "builder" && isOrchestratorModel(val)) {
          return { error: `${key} cannot be an Orchestrator preset` };
        }
        if (availableModelIds && availableModelIds.length > 0) {
          const target = baseModelId(val);
          if (!availableModelIds.some((id) => baseModelId(id) === target)) {
            return { error: `${key}: unknown model "${val}"` };
          }
        }
      }
      return {
        patch: { [role]: { model: val } },
        formatted: val ?? "(default)",
      };
    }
    case "orchestrator.planner.effort":
    case "orchestrator.builder.effort": {
      const role = key === "orchestrator.planner.effort" ? "planner" : "builder";
      if (isClearToken(rawValue)) {
        return { patch: { [role]: { effort: undefined } }, formatted: "(default)" };
      }
      const lower = rawValue.toLowerCase();
      if (!isValidEffortLevel(lower)) {
        return { error: `${key} expects ${VALID_EFFORT_LEVELS.join("|")}|default` };
      }
      return {
        patch: { [role]: { effort: lower } },
        formatted: lower,
        ...(role === "builder" && lower === "xhigh"
          ? { note: "Warning: xhigh on builders can erase tier-spread savings." }
          : {}),
      };
    }
  }
}

function reportConfigFeedback(ctx: SessionlessSlashContext, message: string): void {
  if (ctx.session) {
    ctx.store.appendSystemMessage(ctx.session.sessionId, message);
  } else {
    ctx.showStatusNotice(message);
  }
}

function parseConfigSetPatch(
  key: ConfigKey,
  rawValue: string,
  availableModelIds?: readonly string[],
): { patch: LocalConfigPatch; formatted: string; note?: string } | { error: string } {
  if (key === "theme") {
    const val = parseConfigTheme(rawValue);
    if (val === undefined) return { error: "theme expects auto|dark|light" };
    return { patch: { theme: val }, formatted: val };
  }
  if (key === "colorblind") {
    const val = parseConfigBoolean(rawValue);
    if (val === undefined) return { error: "colorblind expects true|false|on|off" };
    return { patch: { colorblind: val }, formatted: String(val) };
  }
  if (key === "sharedCheckoutWarning") {
    const val = parseConfigBoolean(rawValue);
    if (val === undefined) return { error: "sharedCheckoutWarning expects true|false|on|off" };
    return { patch: { sharedCheckoutWarning: val }, formatted: String(val) };
  }
  if (key === "fileCheckpoints") {
    const val = parseConfigBoolean(rawValue);
    if (val === undefined) return { error: "fileCheckpoints expects true|false|on|off" };
    return { patch: { fileCheckpoints: val }, formatted: String(val) };
  }
  const orch = parseOrchestratorSetPatch(key, rawValue, availableModelIds);
  if ("error" in orch) return orch;
  return {
    patch: { orchestrator: orch.patch },
    formatted: orch.formatted,
    ...(orch.note ? { note: orch.note } : {}),
  };
}

const configHandler: SessionlessSlashHandler = (ctx, args) => {
  const trimmed = args.trim();
  if (!trimmed) {
    ctx.openOverlay({ kind: "settings", tab: "config" });
    return;
  }
  const tokens = trimmed.split(/\s+/);
  const sub = tokens[0]?.toLowerCase();
  if (sub === "get" && tokens.length === 2) {
    const rawKey = tokens[1]!;
    const resolved = resolveConfigKey(rawKey);
    if (!resolved) {
      ctx.setBannerError(`Unknown config key: ${rawKey}`);
      return;
    }
    ctx.setBannerError(null);
    reportConfigFeedback(ctx, `${rawKey} = ${formatConfigValue(ctx.localConfig, resolved)}`);
    return;
  }
  if (sub === "set" && tokens.length >= 3) {
    const rawKey = tokens[1]!;
    const resolved = resolveConfigKey(rawKey);
    if (!resolved) {
      ctx.setBannerError(`Unknown config key: ${rawKey}`);
      return;
    }
    if (!ctx.updateConfig) {
      ctx.setBannerError("Config updates are unavailable");
      return;
    }
    const parsed = parseConfigSetPatch(
      resolved,
      tokens.slice(2).join(" "),
      ctx.session?.availableModels?.map((m) => m.modelId),
    );
    if ("error" in parsed) {
      ctx.setBannerError(parsed.error);
      return;
    }
    ctx.setBannerError(null);
    ctx.updateConfig(parsed.patch);
    const suffix = parsed.note ? ` (${parsed.note})` : "";
    reportConfigFeedback(ctx, `Set ${rawKey} = ${parsed.formatted}${suffix}`);
    return;
  }
  ctx.setBannerError(CONFIG_USAGE);
};

const restartHandler: SessionlessSlashHandler = (ctx) => {
  if (!ctx.client.restart) {
    ctx.setBannerError("Restart is unavailable");
    return;
  }
  const activeTurnCount = ctx.store.listSessions().filter((s) => isSessionTurnRunning(s.status)).length;
  ctx.setBannerError(null);
  if (activeTurnCount > 0) {
    ctx.openOverlay({ kind: "restart_confirm", activeTurnCount });
    return;
  }
  ctx.restartBackend();
};

export const DIFF_USAGE = "Usage: /diff [ref]";
export const RESTORE_USAGE = "Usage: /restore (takes no arguments)";
export const DOCTOR_USAGE = "Usage: /doctor (takes no arguments)";
export const VIEW_USAGE = "Usage: /view (the newest tool call with hidden content; [ and ] move between calls)";
export const SCROLLBACK_USAGE = "Usage: /scrollback (takes no arguments)";

interface PendingDoctorRun {
  promise: Promise<DoctorReport>;
  token: number;
}

const pendingDoctorRuns = new WeakMap<SessionStore, PendingDoctorRun>();
let nextDoctorToken = 0;

const doctorHandler: SessionlessSlashHandler = (ctx, args) => {
  if (args.trim().length > 0) {
    ctx.setBannerError(DOCTOR_USAGE);
    return;
  }
  ctx.setBannerError(null);
  const initiatingSessionId = ctx.session?.sessionId ?? null;
  const initiatedFromAgents = initiatingSessionId === null && ctx.readOverlayKind?.() === "sessions";
  const isTargetStillActive = (): boolean => {
    if (initiatingSessionId !== null) {
      return (
        Boolean(ctx.store.getSession(initiatingSessionId)) && ctx.store.getActiveSessionId() === initiatingSessionId
      );
    }
    if (initiatedFromAgents) {
      return ctx.readOverlayKind?.() === "sessions";
    }
    return ctx.store.getActiveSessionId() === null && ctx.readOverlayKind?.() !== "sessions";
  };
  nextDoctorToken += 1;
  const token = nextDoctorToken;
  let pending = pendingDoctorRuns.get(ctx.store);
  if (pending) {
    pending.token = token;
  } else {
    const cwd = ctx.session?.cwd || ctx.launchFolder || ctx.workspaceRoot;
    const probe = ctx.runDoctor ? ctx.runDoctor() : runDoctor({ cwd });
    const entry: PendingDoctorRun = { promise: probe, token };
    pendingDoctorRuns.set(ctx.store, entry);
    pending = entry;
    const cleanup = () => {
      if (pendingDoctorRuns.get(ctx.store) === entry) {
        pendingDoctorRuns.delete(ctx.store);
      }
    };
    void probe.then(cleanup, cleanup);
  }
  const activeRun = pending;
  void activeRun.promise
    .then((report) => {
      if (activeRun.token !== token || !isTargetStillActive()) {
        return;
      }
      if (initiatingSessionId !== null) {
        ctx.store.appendSystemMessage(initiatingSessionId, formatDoctorReport(report));
        return;
      }
      if (report.ok) {
        ctx.showStatusNotice(formatDoctorSummary(report));
      } else {
        ctx.setBannerError(formatDoctorSummary(report));
      }
    })
    .catch((error) => {
      if (activeRun.token !== token || !isTargetStillActive()) {
        return;
      }
      ctx.setBannerError(`Doctor failed: ${errorMessage(error)}`);
    });
};

const scrollbackHandler: SlashHandler = (ctx, args) => {
  if (args.trim().length > 0) {
    ctx.setBannerError(SCROLLBACK_USAGE);
    return;
  }
  const entries = ctx.session.activeTurn ? [...ctx.session.entries, ctx.session.activeTurn] : ctx.session.entries;
  const view = ctx.transcriptView ?? { columns: 80, expanded: false };
  const snapshot = buildScrollbackText(entries, {
    width: view.columns,
    chatDetail: ctx.localConfig?.chatDetail ?? "detailed",
    fileIcons: ctx.localConfig?.fileIcons ?? "unicode",
    workspaceRoot: ctx.session.cwd || ctx.launchFolder || ctx.workspaceRoot,
    transcriptExpanded: view.expanded,
    expansionOverrides: view.overrides,
    ...(ctx.session.activeTurn ? { activeEntryId: ctx.session.activeTurn.id } : {}),
  });
  if (!snapshot) {
    ctx.showStatusNotice("No transcript to view yet");
    return;
  }
  if (!ctx.openScrollback) {
    ctx.showStatusNotice("Scrollback view isn't supported on this terminal");
    return;
  }
  ctx.openScrollback(snapshot.text);
};

const viewHandler: SlashHandler = (ctx, args) => {
  if (args.trim().length > 0) {
    ctx.setBannerError(VIEW_USAGE);
    return;
  }
  const view = ctx.transcriptView ?? { columns: 80, expanded: false };
  const target = pickViewTarget(ctx.session, {
    width: transcriptToolRowWidth(view.contentWidth?.() ?? view.columns),
    workspaceRoot: ctx.session.cwd || ctx.launchFolder || ctx.workspaceRoot,
    fileIcons: ctx.localConfig?.fileIcons ?? "unicode",
    chatDetail: ctx.localConfig?.chatDetail ?? "detailed",
    expanded: view.expanded,
    overrides: view.overrides,
  });
  if (!target) {
    ctx.store.appendSystemMessage(ctx.session.sessionId, "No tool calls to view yet");
    return;
  }
  ctx.openOverlay({ kind: "tool_view", target });
};

const SESSIONLESS_HANDLERS: Readonly<Record<string, SessionlessSlashHandler>> = {
  clear: clearCurrentSession,
  new: startFreshSession,
  help: helpHandler,
  commands: helpHandler,
  usage: openUsage,
  quota: quotaHandler,
  config: configHandler,
  resume: openResumeOverlay,
  restart: restartHandler,
  logout: logoutHandler,
  doctor: doctorHandler,
  "remote-control": remoteControlHandler,
};

export const SESSIONLESS_LOCAL_COMMANDS: ReadonlySet<string> = new Set(Object.keys(SESSIONLESS_HANDLERS));

export function isSessionlessSlashCommand(name: string): boolean {
  return SESSIONLESS_LOCAL_COMMANDS.has(name);
}

export const LOCAL_SLASH_HANDLERS: Readonly<Record<string, SlashHandler>> = {
  ...pickerHandlers,
  ...SESSIONLESS_HANDLERS,
  export: (ctx, args) => {
    const match = /^(md|json|html)(?:\s+(.+))?$/.exec(args.trim() || "md");
    const format = match?.[1];
    if (format !== "md" && format !== "json" && format !== "html") {
      ctx.setBannerError("Usage: /export [md|json|html] [path]");
      return;
    }
    const { session, store } = ctx;
    const current = () => store.getActiveSessionId() === session.sessionId;
    void writeTranscript(session, store.getSessionLocalMeta(session.sessionId), format, match?.[2])
      .then((file) => {
        if (current()) ctx.showStatusNotice("Exported " + stripTerminalControls(file));
      })
      .catch((error) => {
        if (current()) ctx.setBannerError("Export failed: " + errorMessage(error));
      });
  },
  context: (ctx) => ctx.openOverlay({ kind: "context" }),
  find: (ctx, args) => ctx.transcriptView?.find?.(args.trim()),
  scrollback: scrollbackHandler,
  view: viewHandler,
  review: reviewHandler,
  diff: (ctx, args) => {
    const baseRef = args.trim();
    if (/\s/.test(baseRef)) ctx.setBannerError(DIFF_USAGE);
    else ctx.openOverlay({ kind: "diff", ...(baseRef ? { baseRef } : {}) });
  },
  restore: (ctx, args) => {
    if (args.trim().length > 0) {
      ctx.setBannerError(RESTORE_USAGE);
      return;
    }
    ctx.setBannerError(null);
    ctx.openOverlay({ kind: "restore" });
  },
  rename: renameHandler,
  color: colorHandler,
  reload: reloadHandler,
  fork: forkHandler,
  "add-dir": addDirHandler,
  focus: focusHandler,
  copy: copyHandler,
  plan: planHandler,
  init: initHandler,
};

const COMMANDS_WITH_ARGS_FORWARDED = new Set([
  ...LOCAL_SLASH_COMMANDS.filter((c) => c.pickerKind && c.name !== "color").map((c) => c.name),
  "plan",
]);

export function dispatchSlash(
  ctx: SessionlessSlashContext,
  slash: ParsedSlashCommand,
): "handled" | "forward" | "needs_session" | "unknown" {
  if (Object.hasOwn(SESSIONLESS_HANDLERS, slash.name)) {
    SESSIONLESS_HANDLERS[slash.name]!(ctx, slash.args);
    return "handled";
  }
  const handler = Object.hasOwn(LOCAL_SLASH_HANDLERS, slash.name) ? LOCAL_SLASH_HANDLERS[slash.name] : undefined;
  if (handler && ctx.session === null) {
    return "needs_session";
  }
  const forwardWithArgs = slash.args.trim() !== "" && COMMANDS_WITH_ARGS_FORWARDED.has(slash.name);
  if (handler && !forwardWithArgs) {
    handler({ ...ctx, session: ctx.session! }, slash.args);
    return "handled";
  }
  if (ctx.session === null) {
    return AGY_BUILTIN_COMMANDS.has(slash.name.toLowerCase()) ? "needs_session" : "unknown";
  }
  return isAdvertisedCommand(slash.name, ctx.session.availableCommands) ? "forward" : "unknown";
}
