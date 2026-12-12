import os from "node:os";
import path from "node:path";

/**
 * `filePath` relative to `workspaceRoot` when it is an absolute path inside the workspace;
 * otherwise `filePath` unchanged. A relative path is never resolved against the process cwd.
 * A path written with forward slashes keeps them, so agy's POSIX-style paths read the same on Windows.
 */
export function workspaceRelativePath(filePath: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(workspaceRoot, filePath);
  if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) return filePath;
  return filePath.includes("\\") ? rel : rel.split(path.sep).join("/");
}

/**
 * Resolve `~`, `~/` (and `~\` on Windows) and relative paths (against `base`) to an absolute
 * path. `~user` is not expanded.
 */
export function resolveUserPath(raw: string, base: string | (() => string)): string {
  const home = os.homedir();
  const expanded =
    raw === "~"
      ? home
      : raw.startsWith("~/") || (process.platform === "win32" && raw.startsWith("~\\"))
        ? path.join(home, raw.slice(2))
        : raw;
  // A lazy base is read only for a relative path (it may be a current folder that is gone).
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(typeof base === "function" ? base() : base, expanded);
}
