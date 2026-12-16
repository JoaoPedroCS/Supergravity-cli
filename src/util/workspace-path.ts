import os from "node:os";
import path from "node:path";

export function workspaceRelativePath(filePath: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(workspaceRoot, filePath);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) return filePath;
  return filePath.includes("\\") ? rel : rel.split(path.sep).join("/");
}

export function resolveUserPath(raw: string, base: string | (() => string)): string {
  const home = os.homedir();
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))
        ? path.join(home, raw.slice(2))
        : raw;
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(typeof base === "function" ? base() : base, expanded);
}
