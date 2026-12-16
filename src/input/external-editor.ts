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

export function resolveEditor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): EditorCommand {
  for (const name of ["VISUAL", "EDITOR"]) {
    const value = env[name]?.trim();
    if (!value) continue;
    const [cmd, ...args] = splitCommandLine(value);
    if (cmd) return { cmd, args };
  }
  return platform === "win32" ? { cmd: "notepad.exe", args: [] } : { cmd: "vi", args: [] };
}

export function editedDraftText(original: string, saved: string): EditorResult {
  if (saved === original) return { kind: "unchanged" };
  let text = saved.replace(/\r\n?/g, "\n");
  if (text.endsWith("\n") && !original.endsWith("\n")) text = text.slice(0, -1);
  return text === original ? { kind: "unchanged" } : { kind: "edited", text };
}

let activeEditor: { child: ChildProcess; dir: string } | null = null;
let restoreSignalKeys: (() => void) | null = null;

/** Disable terminal signal keys while the editor owns fd 0: agy shares sgy's process group. */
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

export function releaseActiveEditor(): void {
  const editor = activeEditor;
  if (editor) {
    editor.child.kill("SIGKILL");
    try {
      fs.rmSync(editor.dir, { recursive: true, force: true });
    } catch {}
  }
  restoreSignalKeys?.();
}

export interface EditTextOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
}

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
