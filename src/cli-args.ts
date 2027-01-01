import fs from "node:fs";
import { parseAbsolutePath, type AbsolutePath } from "./domain/ids.js";
import { stripTerminalControls } from "./util/terminal-text.js";
import { resolveUserPath } from "./util/workspace-path.js";

export interface CliFlags {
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
    if (i === 0 && arg === "doctor") {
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
      if (arg === "--isolated" || arg === "--process-per-session") flags.isolated = true;
      else if (arg === "--debug") flags.debug = true;
      else if (arg === "--no-mouse") flags.noMouse = true;
      else if (arg === "--help" || arg === "-h") flags.help = true;
      else flags.version = true;
    } else {
      flags.unknown.push(arg);
    }
  }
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
