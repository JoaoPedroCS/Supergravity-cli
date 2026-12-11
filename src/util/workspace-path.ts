import path from "node:path";

/**
 * `filePath` relative to `workspaceRoot` when it is an absolute path inside the workspace;
 * otherwise `filePath` unchanged. A relative path is never resolved against the process cwd.
 */
export function workspaceRelativePath(filePath: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(workspaceRoot, filePath);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : filePath;
}
