import fs from "node:fs";
import { stripTerminalControls } from "./util/terminal-text.js";
import { resolveUserPath } from "./util/workspace-path.js";

// Kept light on purpose (no UI, ACP or React imports): `--help` and `--version` parse the
// arguments before anything else loads.

export interface CliFlags {
  isolated: boolean;
  debug: boolean;
  noMouse: boolean;
  help: boolean;
  version: boolean;
  /** The raw `--cwd` value; see `resolveCwdArg`. */
  cwd?: string | undefined;
  /** Arguments that are not a supported flag (typos, positionals). */
  unknown: string[];
  /** Supported flags used wrongly, as messages (a missing or repeated `--cwd` value). */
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

/**
 * Parse the command line, whole token by token. A hand-written loop rather than `parseArgs`:
 * strict mode stops at the first error (every unknown option is listed together here), and
 * non-strict mode would swallow `--cwd --debug`.
 */
export function parseCliFlags(argv: string[]): CliFlags {
  const flags: CliFlags = {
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
    if (arg === "--cwd") {
      const next = argv[i + 1];
      // A following option is not the folder (`--cwd=-x` or `--cwd ./-x` reach a folder
      // named `-x`); an empty next token is consumed and rejected.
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

/** The error text for unknown options and misused flags, or null when there are none. */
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

export type CwdResult = { folder: string } | { error: string };

/**
 * Turn a `--cwd` value into a real folder path: expand `~`, resolve against `base`, follow
 * links, and check it is a folder this process can list. The listing probe reads at most one
 * entry: on Windows `fs.access` can pass a folder whose ACL denies listing it, so the probe
 * is the real check there.
 */
export function resolveCwdArg(
  raw: string,
  base: string | (() => string) = () => process.cwd(),
): CwdResult {
  const shown = stripTerminalControls(raw);
  let target: string;
  try {
    target = resolveUserPath(raw, base);
  } catch {
    // Only a relative value reads the current folder, and it is gone.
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
        code === "EACCES" || code === "EPERM"
          ? `--cwd: can't open folder: ${shown}`
          : `--cwd: not a folder: ${shown}`,
    };
  }
  try {
    fs.accessSync(real, fs.constants.R_OK | fs.constants.X_OK);
    const dir = fs.opendirSync(real);
    try {
      dir.readSync();
    } finally {
      dir.closeSync();
    }
  } catch {
    return { error: `--cwd: can't open folder: ${shown}` };
  }
  return { folder: real };
}
