import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errorMessage } from "../util/guards.js";

export interface EditorCommand {
  cmd: string;
  args: string[];
}

export type EditorResult =
  { kind: "edited"; text: string } | { kind: "unchanged" } | { kind: "failed"; message: string };

const SET_EDITOR_HINT = "Set VISUAL or EDITOR (for example `export EDITOR=nano`, or `code --wait` for a GUI editor)";

/**
 * Split an editor setting into words the way a shell would for plain quoting:
 * `"C:\Program Files\ed.exe" --wait` or `code --wait`. No expansion is done.
 */
export function splitCommandLine(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** `VISUAL`, then `EDITOR` (each only when not blank), else `vi` or, on Windows, `notepad.exe`. */
export function resolveEditor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): EditorCommand {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = env[name]?.trim();
    if (!value) continue;
    const [cmd, ...args] = splitCommandLine(value);
    if (cmd) return { cmd, args };
  }
  return platform === "win32" ? { cmd: "notepad.exe", args: [] } : { cmd: "vi", args: [] };
}

/**
 * The text an editor saved, as a draft: line endings normalized and at most one final newline
 * the editor added dropped. A file left as it was is `unchanged`, compared before any trimming.
 */
export function editedDraftText(original: string, saved: string): EditorResult {
  if (saved === original) return { kind: "unchanged" };
  let text = saved.replace(/\r\n?/g, "\n");
  if (text.endsWith("\n") && !original.endsWith("\n")) text = text.slice(0, -1);
  return text === original ? { kind: "unchanged" } : { kind: "edited", text };
}

let activeEditor: { child: ChildProcess; dir: string } | null = null;
let restoreSignalKeys: (() => void) | null = null;

/**
 * Switch off the terminal's signal keys (Ctrl+C, Ctrl+Z, Ctrl+\) on fd 0 while a child owns
 * it: agy shares sgy's process group, so a terminal interrupt would reach agy too. The editor
 * still gets the keys as input. Returns the undo, or null when `stty` can't do it.
 */
export function withoutSignalKeys(): (() => void) | null {
  const saved = spawnSync("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
  const settings = saved.status === 0 ? saved.stdout.trim() : "";
  if (!settings) return null;
  const off = spawnSync("stty", ["-isig"], { stdio: ["inherit", "ignore", "ignore"] });
  if (off.status !== 0) return null;
  const restore = (): void => {
    if (restoreSignalKeys !== restore) return;
    restoreSignalKeys = null;
    spawnSync("stty", [settings], { stdio: ["inherit", "ignore", "ignore"] });
  };
  restoreSignalKeys = restore;
  return restore;
}

/** sgy is exiting with the editor open: stop the editor and give the terminal its signal keys back. */
export function releaseActiveEditor(): void {
  const editor = activeEditor;
  if (editor) {
    // A fatal exit cannot wait for the child's exit event or the async finally block.
    editor.child.kill("SIGKILL");
    try {
      fs.rmSync(editor.dir, { recursive: true, force: true });
    } catch {
      // Continue restoring the terminal even if the filesystem is unavailable.
    }
  }
  restoreSignalKeys?.();
}

export interface EditTextOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Test seam; defaults to `child_process.spawn`. */
  spawnImpl?: typeof spawn;
}

/**
 * Write `text` to a private temporary file, run the editor on it with the terminal inherited,
 * and read it back. The draft goes only into the file, never into arguments or the
 * environment. The folder is always removed.
 */
export async function editTextInEditor(text: string, options: EditTextOptions = {}): Promise<EditorResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnImpl ?? spawn;
  const editor = resolveEditor(env, platform);
  let dir: string | null = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sgy-edit-"));
    fs.chmodSync(dir, 0o700);
    const folder = dir;
    const file = path.join(folder, "prompt.md");
    fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { error: unknown }>(
      (resolve) => {
        let child: ChildProcess;
        try {
          child = spawnFn(editor.cmd, [...editor.args, file], { stdio: "inherit", env });
        } catch (error) {
          resolve({ error });
          return;
        }
        activeEditor = { child, dir: folder };
        child.once("error", (error) => resolve({ error }));
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );
    if ("error" in exit) {
      return {
        kind: "failed",
        message: `Couldn't start ${editor.cmd}: ${errorMessage(exit.error)}. ${SET_EDITOR_HINT}.`,
      };
    }
    if (exit.code !== 0) {
      const how = exit.signal ? `was stopped by ${exit.signal}` : `exited with code ${exit.code}`;
      return { kind: "failed", message: `${editor.cmd} ${how}; the draft is unchanged.` };
    }
    return editedDraftText(text, fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { kind: "failed", message: `The editor's draft file failed: ${errorMessage(error)}` };
  } finally {
    activeEditor = null;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
