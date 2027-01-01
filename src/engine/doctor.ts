import fs from "node:fs";
import path from "node:path";
import { checkAgyAvailability } from "../acp/agy-command.js";
import { runGit } from "../git/git-command.js";
import { resolveEditor } from "../input/external-editor.js";
import { resolveStateDir } from "../store/state-dir.js";
import { errorMessage } from "../util/guards.js";
import { isDumbTerminal, isTmux, supportsHyperlinks, supportsTruecolor } from "../util/terminal-caps.js";
import { stripTerminalControls } from "../util/terminal-text.js";

export type DoctorStatus = "ok" | "warn" | "fail";
export type DoctorCheckId = "agy" | "git" | "clipboard" | "editor" | "state_dir" | "terminal";

export interface DoctorCheck {
  readonly id: DoctorCheckId;
  readonly label: string;
  readonly required: boolean;
  readonly status: DoctorStatus;
  readonly detail: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  cwd?: string;
  checkAgy?: typeof checkAgyAvailability;
  runGit?: typeof runGit;
  findExecutable?: (cmd: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  resolveStateDir?: typeof resolveStateDir;
}

const MAX_DETAIL_CHARS = 200;
const GIT_VERSION_TIMEOUT_MS = 3_000;
const GIT_VERSION_MAX_BYTES = 2_048;
const DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];

function sanitizeBounded(raw: string): string {
  const clean = stripTerminalControls(raw, { keepLayout: true }).replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= MAX_DETAIL_CHARS) {
    return clean;
  }
  return `${chars.slice(0, MAX_DETAIL_CHARS - 1).join("")}…`;
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (Object.hasOwn(env, name)) {
    return env[name];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvCaseInsensitive(env, "PATHEXT");
  if (!raw?.trim()) {
    return DEFAULT_WINDOWS_PATHEXT;
  }
  const list = raw
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.startsWith("."));
  return list.length > 0 ? list : DEFAULT_WINDOWS_PATHEXT;
}

export function findExecutableOnPath(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = cmd.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const p = platform === "win32" ? path.win32 : path.posix;
  const hasSeparator = trimmed.includes("/") || trimmed.includes("\\");
  const exts = platform === "win32" ? windowsExtensions(env) : [];
  const hasExt = platform === "win32" && p.extname(trimmed).length > 0;

  const tryBase = (base: string): string | null => {
    if (platform !== "win32") {
      return isExecutableFile(base, platform) ? base : null;
    }
    if (hasExt && isExecutableFile(base, platform)) {
      return base;
    }
    for (const ext of exts) {
      const candidate = `${base}${ext}`;
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
    return null;
  };

  if (hasSeparator) {
    return tryBase(trimmed);
  }

  const pathValue = getEnvCaseInsensitive(env, "PATH") ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (dir.length === 0) {
      continue;
    }
    const found = tryBase(p.join(dir, trimmed));
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function clipboardCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): readonly string[] {
  if (platform === "darwin") {
    return ["pbcopy", "pbpaste"];
  }
  if (platform === "win32") {
    return ["powershell.exe", "pwsh"];
  }
  if (env.WAYLAND_DISPLAY) {
    return ["wl-copy", "wl-paste", "xclip", "xsel"];
  }
  return ["xclip", "xsel", "wl-copy", "wl-paste"];
}

function checkStateDir(stateDir: string, platform: NodeJS.Platform): Omit<DoctorCheck, "id" | "label" | "required"> {
  const safePath = sanitizeBounded(stateDir);
  const p = platform === "win32" ? path.win32 : path;
  const rwMask =
    platform === "win32"
      ? fs.constants.R_OK | fs.constants.W_OK
      : fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK;
  const parentMask = platform === "win32" ? fs.constants.W_OK : fs.constants.W_OK | fs.constants.X_OK;

  try {
    const stat = fs.statSync(stateDir);
    if (!stat.isDirectory()) {
      return { status: "fail", detail: `${safePath} is not a directory` };
    }
    try {
      fs.accessSync(stateDir, rwMask);
    } catch {
      return { status: "fail", detail: `${safePath} is not readable and writable` };
    }
    const modeLabel =
      platform === "win32" ? "writable" : `writable, mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")}`;
    return { status: "ok", detail: `${safePath} (${modeLabel})` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return { status: "fail", detail: `${safePath} (${sanitizeBounded(errorMessage(error))})` };
    }
  }

  let current = p.dirname(stateDir);
  for (;;) {
    try {
      const stat = fs.statSync(current);
      if (!stat.isDirectory()) {
        return {
          status: "fail",
          detail: `${safePath} (nearest existing ancestor ${sanitizeBounded(current)} is not a directory)`,
        };
      }
      try {
        fs.accessSync(current, parentMask);
        return {
          status: "ok",
          detail: `${safePath} (not created yet; parent ${sanitizeBounded(current)} is writable)`,
        };
      } catch {
        return {
          status: "fail",
          detail: `${safePath} (parent ${sanitizeBounded(current)} is not writable)`,
        };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        return { status: "fail", detail: `${safePath} (${sanitizeBounded(errorMessage(error))})` };
      }
      const next = p.dirname(current);
      if (next === current) {
        return { status: "fail", detail: `${safePath} (no existing parent directory)` };
      }
      current = next;
    }
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const checkAgy = options.checkAgy ?? checkAgyAvailability;
  const runGitImpl = options.runGit ?? runGit;
  const findExec = options.findExecutable ?? findExecutableOnPath;
  const resolveDir = options.resolveStateDir ?? resolveStateDir;

  let cwd = options.cwd;
  if (!cwd) {
    try {
      cwd = process.cwd();
    } catch {
      cwd = ".";
    }
  }

  const [agyResult, gitResult] = await Promise.all([
    checkAgy(undefined, { env }),
    runGitImpl(["--version"], {
      cwd,
      env,
      timeoutMs: GIT_VERSION_TIMEOUT_MS,
      maxBytes: GIT_VERSION_MAX_BYTES,
    }),
  ]);

  const agyCheck: DoctorCheck = !agyResult.ok
    ? {
        id: "agy",
        label: "agy",
        required: true,
        status: "fail",
        detail: sanitizeBounded(agyResult.error),
      }
    : agyResult.version
      ? {
          id: "agy",
          label: "agy",
          required: true,
          status: "ok",
          detail: `v${sanitizeBounded(agyResult.version)} (auth not verified by doctor)`,
        }
      : {
          id: "agy",
          label: "agy",
          required: true,
          status: "warn",
          detail: "available (version unknown; auth not verified by doctor)",
        };

  const gitCheck: DoctorCheck = gitResult.ok
    ? {
        id: "git",
        label: "git",
        required: false,
        status: "ok",
        detail: sanitizeBounded(gitResult.stdout.toString("utf8").split(/\r?\n/)[0] ?? "") || "available",
      }
    : {
        id: "git",
        label: "git",
        required: false,
        status: "warn",
        detail:
          gitResult.reason === "missing-git"
            ? "not found on PATH (optional; /diff and branch badges need git)"
            : `unavailable (${gitResult.reason})`,
      };

  const foundClipboard = clipboardCandidates(platform, env).filter((bin) => findExec(bin, env, platform) !== null);
  const clipboardCheck: DoctorCheck =
    foundClipboard.length > 0
      ? {
          id: "clipboard",
          label: "clipboard",
          required: false,
          status: "ok",
          detail: foundClipboard.join(", "),
        }
      : {
          id: "clipboard",
          label: "clipboard",
          required: false,
          status: "warn",
          detail: "no OS clipboard binary found (OSC 52 fallback only)",
        };

  const editor = resolveEditor(env, platform);
  const editorPath = findExec(editor.cmd, env, platform);
  const editorDisplay = sanitizeBounded([editor.cmd, ...editor.args].join(" "));
  const editorCheck: DoctorCheck =
    editorPath !== null
      ? {
          id: "editor",
          label: "editor",
          required: false,
          status: "ok",
          detail: editorDisplay,
        }
      : {
          id: "editor",
          label: "editor",
          required: false,
          status: "warn",
          detail: `${sanitizeBounded(editor.cmd)} not found on PATH (set VISUAL or EDITOR for Ctrl+G)`,
        };

  const stateDir = resolveDir(env, undefined, platform);
  const stateDirCheck: DoctorCheck = {
    id: "state_dir",
    label: "state dir",
    required: true,
    ...checkStateDir(stateDir, platform),
  };

  const termName = sanitizeBounded(env.TERM?.trim() || "(unset)");
  const dumb = isDumbTerminal(env);
  const terminalDetail = [
    `TERM=${termName}`,
    `truecolor=${supportsTruecolor(env) ? "yes" : "no"}`,
    `hyperlinks=${supportsHyperlinks(env) ? "yes" : "no"}`,
    `tmux=${isTmux(env) ? "yes" : "no"}`,
  ].join(", ");
  const terminalCheck: DoctorCheck = {
    id: "terminal",
    label: "terminal",
    required: false,
    status: dumb ? "warn" : "ok",
    detail: dumb ? `${terminalDetail} (dumb terminal; limited TUI features)` : terminalDetail,
  };

  const checks: readonly DoctorCheck[] = [
    agyCheck,
    gitCheck,
    clipboardCheck,
    editorCheck,
    stateDirCheck,
    terminalCheck,
  ];
  const ok = checks.every((check) => !check.required || check.status !== "fail");
  return { ok, checks };
}

function statusIcon(status: DoctorStatus): string {
  switch (status) {
    case "ok":
      return "✓";
    case "warn":
      return "⚠";
    case "fail":
      return "✕";
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const heading = report.ok
    ? "Supergravity doctor — all required checks passed"
    : "Supergravity doctor — required checks failed";
  const lines = report.checks.map((check) => `  ${statusIcon(check.status)} ${check.label}: ${check.detail}`);
  return [heading, ...lines].join("\n");
}

export function formatDoctorSummary(report: DoctorReport): string {
  const failing = report.checks.filter((check) => check.required && check.status === "fail");
  if (failing.length > 0) {
    return `Doctor failed: ${failing.map((c) => `${c.label} (${c.detail})`).join(" · ")}`;
  }
  const warnings = report.checks.filter((check) => check.status === "warn");
  if (warnings.length > 0) {
    return `Doctor ok with warnings: ${warnings.map((c) => `${c.label}: ${c.detail}`).join(" · ")}`;
  }
  const agy = report.checks.find((c) => c.id === "agy");
  return `Doctor ok${agy ? ` · agy ${agy.detail}` : ""}`;
}
