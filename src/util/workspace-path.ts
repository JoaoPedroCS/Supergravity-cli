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
