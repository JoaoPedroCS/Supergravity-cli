import fs from "node:fs";
import { parseAbsolutePath, type AbsolutePath } from "./domain/ids.js";
import { stripTerminalControls } from "./util/terminal-text.js";
import { resolveUserPath } from "./util/workspace-path.js";

export interface CliFlags {
  continue?: boolean;
  resume?: string;
  prompt?: string;
  modelId?: string;
  effort?: string;
  modeId?: string;
  doctor: boolean;
  isolated: boolean;
  debug: boolean;
  noMouse: boolean;
  help: boolean;
  version: boolean;
  cwd?: string | undefined;
  unknown: string[];
  problems: string[];
}

const BOOLEAN_FLAGS = new Set([
  "--isolated",
  "--process-per-session",
  "--debug",
  "--no-mouse",
  "--help",
  "-h",
  "--version",
  "-v",
]);

export function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
    doctor: false,
    isolated: false,
    debug: false,
    noMouse: false,
    help: false,
    version: false,
    cwd: undefined,
    unknown: [],
    problems: [],
  };
  const seen = new Set<string>();
  const duplicate = (name: string) => {
    if (seen.has(name)) {
      flags.problems.push("option '" + name + "' was given more than once");
      return true;
    }
    seen.add(name);
    return false;
  };
  let literal = false;
  let cwdCount = 0;
  const takeCwd = (value: string): void => {
    cwdCount += 1;
    if (value.length === 0) {
      flags.problems.push("option '--cwd' needs a folder");
    } else if (flags.cwd === undefined) {
      flags.cwd = value;
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (literal || (!arg.startsWith("-") && !(i === 0 && arg === "doctor"))) {
      if (flags.prompt !== undefined || flags.doctor) flags.problems.push("unexpected extra positional argument");
      else flags.prompt = arg;
      continue;
    }
    if (arg === "-c" || arg === "--continue") {
      duplicate("--continue");
      flags.continue = true;
    } else if (arg === "-r" || arg === "--resume" || arg.startsWith("--resume=")) {
      duplicate("--resume");
      const next = argv[i + 1];
      flags.resume = arg.startsWith("--resume=")
        ? arg.slice(9)
        : next !== undefined && !next.startsWith("-")
          ? argv[++i]!
          : "";
    } else if (/^--(model|mode|effort)(=|$)/.test(arg)) {
      const name = arg.split("=")[0]!;
      const next = argv[i + 1];
      const value = arg.includes("=")
        ? arg.slice(name.length + 1)
        : next !== undefined && !next.startsWith("-")
          ? argv[++i]!
          : "";
      if (duplicate(name)) continue;
      if (!value.trim()) flags.problems.push("option '" + name + "' needs a value");
      else flags[name === "--model" ? "modelId" : name === "--mode" ? "modeId" : "effort"] = value;
    } else if (i === 0 && arg === "doctor") {
      flags.doctor = true;
    } else if (arg === "--cwd") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        cwdCount += 1;
        flags.problems.push("option '--cwd' needs a folder");
      } else {
        takeCwd(next);
        i += 1;
      }
    } else if (arg.startsWith("--cwd=")) {
      takeCwd(arg.slice("--cwd=".length));
    } else if (BOOLEAN_FLAGS.has(arg)) {
      duplicate(
        ({ "-h": "--help", "-v": "--version", "--process-per-session": "--isolated" } as Record<string, string>)[arg] ??
          arg,
      );
      if (arg === "--isolated" || arg === "--process-per-session") flags.isolated = true;
      else if (arg === "--debug") flags.debug = true;
      else if (arg === "--no-mouse") flags.noMouse = true;
      else if (arg === "--help" || arg === "-h") flags.help = true;
      else flags.version = true;
    } else {
      flags.unknown.push(arg);
    }
  }
  if (flags.continue && flags.resume !== undefined) flags.problems.push("--continue conflicts with --resume");
  if (flags.doctor && (flags.continue || flags.resume !== undefined || flags.modelId || flags.effort || flags.modeId))
    flags.problems.push("doctor does not accept session options");
  if (cwdCount > 1) flags.problems.push("option '--cwd' was given more than once");
  return flags;
}

export function formatArgumentErrors(flags: Pick<CliFlags, "unknown" | "problems">): string | null {
  if (flags.unknown.length === 0 && flags.problems.length === 0) return null;
  const lines: string[] = [];
  if (flags.unknown.length > 0) {
    const list = flags.unknown.map((arg) => `'${stripTerminalControls(arg)}'`).join(", ");
    lines.push(`unknown option${flags.unknown.length > 1 ? "s" : ""} ${list}`);
  }
  lines.push(...flags.problems);
  lines.push("Run 'sgy --help' for usage.");
  return lines.join("\n");
}

export type CwdResult = { folder: AbsolutePath } | { error: string };

export function resolveCwdArg(raw: string, base: string | (() => string) = () => process.cwd()): CwdResult {
  const shown = stripTerminalControls(raw);
  let target: string;
  try {
    target = resolveUserPath(raw, base);
  } catch {
    return { error: "--cwd: the current folder no longer exists; use an absolute path" };
  }
  let real: string;
  try {
    real = fs.realpathSync(target);
    if (!fs.statSync(real).isDirectory()) return { error: `--cwd: not a folder: ${shown}` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      error:
        code === "EACCES" || code === "EPERM" ? `--cwd: can't open folder: ${shown}` : `--cwd: not a folder: ${shown}`,
    };
  }
  try {
    fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK);
    // On Windows fs.access can pass a folder whose ACL denies listing; opendir + read is the real check.
    const dir = fs.opendirSync(real);
    try {
      dir.readSync();
    } finally {
      dir.closeSync();
    }
  } catch {
    return { error: `--cwd: can't open folder: ${shown}` };
  }
  const folder = parseAbsolutePath(real);
  if (folder === null) {
    return { error: `--cwd: not a folder: ${shown}` };
  }
  return { folder };
}
