import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { QuotaManager } from "../../src/acp/quota.js";
import { isResolvedPathUnderRoot } from "../../src/acp/workspace.js";
import { createInMemoryConfigStore } from "../../src/store/local-config.js";
import { isRecord } from "../../src/util/guards.js";
import { showControls } from "../../src/util/terminal-text.js";
import {
  createSessionDriver,
  type DriverPermissionDecision,
  type DriverPermissionDecisionCallback,
  type DriverPermissionProposal,
  type DriverStartResult,
  type SessionDriver,
  type SessionDriverOptions,
} from "./session-driver.js";
import { selectAllowOnceOption } from "./session-permission-policy.js";

export const LIVE_WAIT_TIMEOUT_MS = 120_000;
export const LIVE_PERMISSION_DECISION_TIMEOUT_MS = 60_000;

export type TtyReadable = Readable & { isTTY?: boolean; ref?: () => void; unref?: () => void };
export type TtyWritable = Writable & { isTTY?: boolean };

const PATH_INPUT_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "targetfile",
  "target_file",
  "filename",
  "file",
  "destination",
  "uri",
]);

const SHELL_INPUT_KEYS = new Set(["command", "cmd", "commandline", "command_line", "script"]);
const CWD_INPUT_KEYS = new Set([
  "cwd",
  "workdir",
  "workingdir",
  "working_dir",
  "workingdirectory",
  "working_directory",
]);
const MCP_SERVER_KEYS = new Set(["servername", "server_name", "server"]);
const MCP_TOOL_KEYS = new Set(["toolname", "tool_name", "tool"]);
const MCP_ARG_KEYS = new Set(["arguments", "args"]);

const SHELL_NAME_RE = /(?:^|[^a-z0-9])(run_command|shell|bash|sh|zsh|powershell|cmd|exec|terminal)(?:$|[^a-z0-9])/i;
const SHELL_TITLE_RE =
  /(?:^|[^a-z0-9._/-])(run_command|shell|bash|sh|zsh|powershell|cmd|exec|terminal)(?:$|[^a-z0-9._/-])/i;
const MCP_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;

export type PermissionTargetResult =
  | { ok: true; resolvedPath: string; relativePath: string }
  | {
      ok: false;
      reason:
        | "shell_not_inferred"
        | "mcp_not_inferred"
        | "ambiguous_path"
        | "escaping_path"
        | "linked_path"
        | "disallowed_path";
    };

export interface McpPermissionAllowlist {
  servers?: Readonly<Record<string, readonly string[]>>;
  directTools?: readonly string[];
}

export interface SupervisedPermissionPolicy {
  allowFiles?: boolean;
  allowedRelativePaths?: readonly string[];
  allowShell?: boolean;
  mcp?: McpPermissionAllowlist;
  allowedTools?: readonly string[];
}

export type SupervisedPermissionPolicyResolver =
  SupervisedPermissionPolicy | ((request: DriverPermissionProposal) => SupervisedPermissionPolicy | null);

export type SupervisedPermissionSubject =
  | { kind: "file"; resolvedPath: string; relativePath: string }
  | { kind: "shell"; command: string; argv?: readonly string[]; cwd?: string; relativeCwd?: string }
  | { kind: "mcp"; server?: string; tool: string; via: "wrapper" | "prefixed" | "direct" }
  | { kind: "tool"; toolName: string; cwd?: string; relativeCwd?: string };

export type SupervisedPermissionRejectionReason =
  | "invalid_workspace"
  | "files_not_allowed"
  | "ambiguous_path"
  | "escaping_path"
  | "linked_path"
  | "disallowed_path"
  | "shell_not_allowed"
  | "shell_missing_command"
  | "shell_conflicting_command"
  | "shell_conflicting_input"
  | "ambiguous_cwd"
  | "escaping_cwd"
  | "linked_cwd"
  | "mcp_not_allowed"
  | "mcp_invalid"
  | "mcp_conflicting_input"
  | "tool_not_allowed";

export type SupervisedPermissionResolution =
  { ok: true; subject: SupervisedPermissionSubject } | { ok: false; reason: SupervisedPermissionRejectionReason };

function isValidMcpIdentifier(value: string): boolean {
  return MCP_IDENTIFIER_RE.test(value);
}

function collectDefinedValues(rawInput: unknown, keys: ReadonlySet<string>): unknown[] {
  if (!isRecord(rawInput)) return [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(rawInput)) {
    if (value !== undefined && keys.has(key.toLowerCase())) {
      values.push(value);
    }
  }
  return values;
}

function hasDefinedKeyInSet(rawInput: unknown, keys: ReadonlySet<string>): boolean {
  return collectDefinedValues(rawInput, keys).length > 0;
}

function hasExplicitMcpKey(rawInput: unknown): boolean {
  return hasDefinedKeyInSet(rawInput, MCP_SERVER_KEYS) || hasDefinedKeyInSet(rawInput, MCP_TOOL_KEYS);
}

function hasDiffContent(request: DriverPermissionProposal): boolean {
  return Boolean(request.content?.some((item) => item.kind === "diff"));
}

function isShellToolName(name: string | undefined): boolean {
  return Boolean(name && SHELL_NAME_RE.test(name));
}

function isShellRequest(request: DriverPermissionProposal): boolean {
  if (isShellToolName(request.name)) return true;
  if (!request.name?.trim() && request.title && SHELL_TITLE_RE.test(request.title)) return true;
  return hasDefinedKeyInSet(request.rawInput, SHELL_INPUT_KEYS);
}

function hasFileSignal(request: DriverPermissionProposal): boolean {
  return hasDiffContent(request) || hasDefinedKeyInSet(request.rawInput, PATH_INPUT_KEYS);
}

function isMcpServerToolAllowed(mcp: McpPermissionAllowlist, server: string, tool: string): boolean {
  if (!mcp.servers || !Object.hasOwn(mcp.servers, server)) {
    return false;
  }
  const allowedTools = mcp.servers[server];
  return Array.isArray(allowedTools) && allowedTools.includes(tool);
}

function isDirectMcpToolMatch(mcp: McpPermissionAllowlist | undefined, name: string | undefined): boolean {
  if (!mcp?.directTools || !name || !isValidMcpIdentifier(name)) {
    return false;
  }
  return mcp.directTools.includes(name);
}

function isMcpSignal(request: DriverPermissionProposal): boolean {
  const name = request.name;
  if (name === "call_mcp_tool") return true;
  if (typeof name === "string" && (name.startsWith("mcp__") || name.includes(":"))) return true;
  return hasExplicitMcpKey(request.rawInput);
}

function resolveMcpSubject(
  request: DriverPermissionProposal,
  policy: SupervisedPermissionPolicy,
): SupervisedPermissionResolution | null {
  const name = request.name;
  const mcp = policy.mcp;
  const explicitSignal = isMcpSignal(request);
  const directMatch = !explicitSignal && isDirectMcpToolMatch(mcp, name);

  if (!explicitSignal && !directMatch) {
    return null;
  }
  if (!mcp) {
    return { ok: false, reason: "mcp_not_allowed" };
  }

  if (name === "call_mcp_tool") {
    if (!isRecord(request.rawInput)) {
      return { ok: false, reason: "mcp_invalid" };
    }
    if (hasDiffContent(request)) {
      return { ok: false, reason: "mcp_conflicting_input" };
    }

    const serverValues: unknown[] = [];
    const toolValues: unknown[] = [];
    let argKeyCount = 0;

    for (const [key, value] of Object.entries(request.rawInput)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (MCP_SERVER_KEYS.has(lower)) {
        serverValues.push(value);
      } else if (MCP_TOOL_KEYS.has(lower)) {
        toolValues.push(value);
      } else if (MCP_ARG_KEYS.has(lower)) {
        argKeyCount += 1;
      } else {
        return { ok: false, reason: "mcp_conflicting_input" };
      }
    }

    if (serverValues.length > 1 || toolValues.length > 1 || argKeyCount > 1) {
      return { ok: false, reason: "mcp_conflicting_input" };
    }
    if (serverValues.length !== 1 || toolValues.length !== 1) {
      return { ok: false, reason: "mcp_invalid" };
    }

    const [server] = serverValues;
    const [tool] = toolValues;
    if (
      typeof server !== "string" ||
      typeof tool !== "string" ||
      !isValidMcpIdentifier(server) ||
      !isValidMcpIdentifier(tool)
    ) {
      return { ok: false, reason: "mcp_invalid" };
    }
    if (!isMcpServerToolAllowed(mcp, server, tool)) {
      return { ok: false, reason: "mcp_not_allowed" };
    }
    return { ok: true, subject: { kind: "mcp", server, tool, via: "wrapper" } };
  }

  if (typeof name === "string" && (name.startsWith("mcp__") || name.includes(":"))) {
    const isDoubleUnderscore = name.startsWith("mcp__");
    const parts = name.split(isDoubleUnderscore ? "__" : ":");
    const [server, tool] = isDoubleUnderscore
      ? parts.length === 3
        ? [parts[1], parts[2]]
        : [undefined, undefined]
      : parts.length === 2
        ? [parts[0], parts[1]]
        : [undefined, undefined];

    if (!server || !tool || !isValidMcpIdentifier(server) || !isValidMcpIdentifier(tool)) {
      return { ok: false, reason: "mcp_invalid" };
    }
    if (
      hasDefinedKeyInSet(request.rawInput, SHELL_INPUT_KEYS) ||
      hasExplicitMcpKey(request.rawInput) ||
      hasDiffContent(request)
    ) {
      return { ok: false, reason: "mcp_conflicting_input" };
    }
    if (!isMcpServerToolAllowed(mcp, server, tool)) {
      return { ok: false, reason: "mcp_not_allowed" };
    }
    return { ok: true, subject: { kind: "mcp", server, tool, via: "prefixed" } };
  }

  if (explicitSignal) {
    return { ok: false, reason: name?.trim() ? "mcp_conflicting_input" : "mcp_invalid" };
  }

  const directTool = name!;
  if (
    isShellToolName(directTool) ||
    hasDefinedKeyInSet(request.rawInput, SHELL_INPUT_KEYS) ||
    hasExplicitMcpKey(request.rawInput) ||
    hasDiffContent(request)
  ) {
    return { ok: false, reason: "mcp_conflicting_input" };
  }
  return { ok: true, subject: { kind: "mcp", tool: directTool, via: "direct" } };
}

function formatShellArg(arg: string): string {
  if (arg.length === 0 || /[\s"\\]/.test(arg)) {
    return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return arg;
}

function normalizeCandidatePath(rawPath: string, unresolvedWorkspace: string, realWorkspace: string): string {
  if (path.isAbsolute(rawPath)) {
    const abs = path.resolve(rawPath);
    if (isResolvedPathUnderRoot(abs, realWorkspace)) {
      return abs;
    }
    if (unresolvedWorkspace !== realWorkspace && isResolvedPathUnderRoot(abs, unresolvedWorkspace)) {
      return path.resolve(realWorkspace, path.relative(unresolvedWorkspace, abs));
    }
    return abs;
  }
  return path.resolve(realWorkspace, rawPath);
}

function inspectPathComponents(targetPath: string, rootDir: string): "ok" | "linked" | "invalid" {
  if (targetPath.includes("\0")) {
    return "invalid";
  }
  const relative = path.relative(rootDir, targetPath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return "ok";
  }
  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    } catch {
      return "invalid";
    }
    if (!stat) break;
    if (stat.isSymbolicLink()) return "linked";
    if (i < parts.length - 1 && !stat.isDirectory()) return "invalid";
  }
  return "ok";
}

function resolveRealWorkspace(workspaceDir: string): { unresolved: string; real: string } | null {
  try {
    const unresolved = path.resolve(workspaceDir);
    const real = fs.realpathSync(unresolved);
    if (!fs.statSync(real).isDirectory()) {
      return null;
    }
    return { unresolved, real };
  } catch {
    return null;
  }
}

type ExplicitCwdResult =
  | { present: false }
  | { present: true; ok: true; cwd: string; relativeCwd: string }
  | { present: true; ok: false; reason: "invalid_workspace" | "ambiguous_cwd" | "escaping_cwd" | "linked_cwd" };

function resolveExplicitCwd(
  request: DriverPermissionProposal,
  workspaceDir: string,
  resolvedWorkspace?: { unresolved: string; real: string },
): ExplicitCwdResult {
  const rawCwds = collectDefinedValues(request.rawInput, CWD_INPUT_KEYS);
  if (rawCwds.length === 0) {
    return { present: false };
  }

  const trimmedCwds: string[] = [];
  for (const value of rawCwds) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
      return { present: true, ok: false, reason: "ambiguous_cwd" };
    }
    trimmedCwds.push(value.trim());
  }

  const workspace = resolvedWorkspace ?? resolveRealWorkspace(workspaceDir);
  if (!workspace) {
    return { present: true, ok: false, reason: "invalid_workspace" };
  }

  const uniqueCwds = new Set(
    trimmedCwds.map((raw) => normalizeCandidatePath(raw, workspace.unresolved, workspace.real)),
  );
  if (uniqueCwds.size !== 1) {
    return { present: true, ok: false, reason: "ambiguous_cwd" };
  }

  const resolvedCwd = [...uniqueCwds][0]!;
  if (!isResolvedPathUnderRoot(resolvedCwd, workspace.real)) {
    return { present: true, ok: false, reason: "escaping_cwd" };
  }
  const componentCheck = inspectPathComponents(resolvedCwd, workspace.real);
  if (componentCheck === "linked") {
    return { present: true, ok: false, reason: "linked_cwd" };
  }
  if (componentCheck === "invalid") {
    return { present: true, ok: false, reason: "ambiguous_cwd" };
  }

  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(resolvedCwd, { throwIfNoEntry: false });
  } catch {
    return { present: true, ok: false, reason: "ambiguous_cwd" };
  }
  if (!stat || !stat.isDirectory()) {
    return { present: true, ok: false, reason: "ambiguous_cwd" };
  }

  try {
    const realCwd = fs.realpathSync(resolvedCwd);
    if (!isResolvedPathUnderRoot(realCwd, workspace.real)) {
      return { present: true, ok: false, reason: "escaping_cwd" };
    }
  } catch {
    return { present: true, ok: false, reason: "escaping_cwd" };
  }

  const rel = path.relative(workspace.real, resolvedCwd);
  return { present: true, ok: true, cwd: resolvedCwd, relativeCwd: rel === "" ? "." : rel };
}

function resolveShellSubject(
  request: DriverPermissionProposal,
  workspaceDir: string,
  policy: SupervisedPermissionPolicy,
): SupervisedPermissionResolution {
  if (!policy.allowShell) {
    return { ok: false, reason: "shell_not_allowed" };
  }
  if (hasFileSignal(request)) {
    return { ok: false, reason: "shell_conflicting_input" };
  }

  const commandValues = collectDefinedValues(request.rawInput, SHELL_INPUT_KEYS);

  if (commandValues.length > 1) {
    return { ok: false, reason: "shell_conflicting_command" };
  }
  if (commandValues.length === 0) {
    return { ok: false, reason: "shell_missing_command" };
  }

  const rawCommand = commandValues[0];
  let command: string;
  let argv: readonly string[] | undefined;

  if (typeof rawCommand === "string") {
    const trimmed = rawCommand.trim();
    if (!trimmed) {
      return { ok: false, reason: "shell_missing_command" };
    }
    command = trimmed;
  } else if (Array.isArray(rawCommand)) {
    if (
      rawCommand.length === 0 ||
      !rawCommand.every((entry): entry is string => typeof entry === "string") ||
      !rawCommand[0]!.trim()
    ) {
      return { ok: false, reason: "shell_missing_command" };
    }
    argv = [...rawCommand];
    command = argv.map(formatShellArg).join(" ");
  } else {
    return { ok: false, reason: "shell_missing_command" };
  }

  const cwdResult = resolveExplicitCwd(request, workspaceDir);
  if (cwdResult.present && !cwdResult.ok) {
    return { ok: false, reason: cwdResult.reason };
  }

  return {
    ok: true,
    subject: {
      kind: "shell",
      command,
      ...(argv ? { argv } : {}),
      ...(cwdResult.present ? { cwd: cwdResult.cwd, relativeCwd: cwdResult.relativeCwd } : {}),
    },
  };
}

function extractFilePaths(request: DriverPermissionProposal): { paths: string[]; hasInvalid: boolean } {
  const paths: string[] = [];
  let hasInvalid = false;

  if (request.content) {
    for (const item of request.content) {
      if (item.kind === "diff") {
        const trimmed = item.path.trim();
        if (!trimmed || trimmed.includes("\0")) {
          hasInvalid = true;
        } else {
          paths.push(trimmed);
        }
      }
    }
  }

  for (const value of collectDefinedValues(request.rawInput, PATH_INPUT_KEYS)) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
      hasInvalid = true;
    } else {
      paths.push(value.trim());
    }
  }

  return { paths, hasInvalid };
}

type FileSubjectResult =
  | { ok: true; resolvedPath: string; relativePath: string }
  | {
      ok: false;
      reason:
        | "invalid_workspace"
        | "ambiguous_path"
        | "escaping_path"
        | "linked_path"
        | "disallowed_path"
        | "ambiguous_cwd"
        | "escaping_cwd"
        | "linked_cwd";
    };

function resolveFileTargetInternal(
  request: DriverPermissionProposal,
  workspaceDir: string,
  allowedRelativePaths?: readonly string[],
): FileSubjectResult {
  const { paths, hasInvalid } = extractFilePaths(request);
  if (hasInvalid || paths.length === 0) {
    return { ok: false, reason: "ambiguous_path" };
  }

  const workspace = resolveRealWorkspace(workspaceDir);
  if (!workspace) {
    return { ok: false, reason: "invalid_workspace" };
  }

  const cwdResult = resolveExplicitCwd(request, workspaceDir, workspace);
  if (cwdResult.present) {
    if (!cwdResult.ok) {
      return { ok: false, reason: cwdResult.reason };
    }
    if (cwdResult.relativeCwd !== ".") {
      return { ok: false, reason: "ambiguous_path" };
    }
  }

  const uniqueResolved = new Set(
    paths.map((rawPath) => normalizeCandidatePath(rawPath, workspace.unresolved, workspace.real)),
  );
  if (uniqueResolved.size !== 1) {
    return { ok: false, reason: "ambiguous_path" };
  }

  const resolvedPath = [...uniqueResolved][0]!;

  if (!isResolvedPathUnderRoot(resolvedPath, workspace.real)) {
    return { ok: false, reason: "escaping_path" };
  }

  if (resolvedPath === workspace.real) {
    return { ok: false, reason: "ambiguous_path" };
  }

  const componentCheck = inspectPathComponents(resolvedPath, workspace.real);
  if (componentCheck === "linked") {
    return { ok: false, reason: "linked_path" };
  }
  if (componentCheck === "invalid") {
    return { ok: false, reason: "ambiguous_path" };
  }

  let existingParent = path.dirname(resolvedPath);
  while (existingParent !== path.dirname(existingParent) && !fs.existsSync(existingParent)) {
    existingParent = path.dirname(existingParent);
  }
  try {
    const realParent = fs.realpathSync(existingParent);
    if (!isResolvedPathUnderRoot(realParent, workspace.real)) {
      return { ok: false, reason: "escaping_path" };
    }
  } catch {
    return { ok: false, reason: "escaping_path" };
  }

  const relativePath = path.relative(workspace.real, resolvedPath);
  if (allowedRelativePaths && !allowedRelativePaths.includes(relativePath)) {
    return { ok: false, reason: "disallowed_path" };
  }

  return { ok: true, resolvedPath, relativePath };
}

export function resolvePermissionTarget(
  request: DriverPermissionProposal,
  workspaceDir: string,
  options?: { allowedRelativePaths?: readonly string[] },
): PermissionTargetResult {
  if (isMcpSignal(request)) {
    return { ok: false, reason: "mcp_not_inferred" };
  }
  if (isShellRequest(request)) {
    return { ok: false, reason: "shell_not_inferred" };
  }

  const result = resolveFileTargetInternal(request, workspaceDir, options?.allowedRelativePaths);
  if (result.ok) {
    return result;
  }
  switch (result.reason) {
    case "escaping_cwd":
    case "invalid_workspace":
      return { ok: false, reason: "escaping_path" };
    case "linked_cwd":
      return { ok: false, reason: "linked_path" };
    case "ambiguous_cwd":
      return { ok: false, reason: "ambiguous_path" };
    default:
      return { ok: false, reason: result.reason };
  }
}

export function resolveSupervisedPermissionSubject(
  request: DriverPermissionProposal,
  workspaceDir: string,
  policy: SupervisedPermissionPolicy,
): SupervisedPermissionResolution {
  const mcpResolution = resolveMcpSubject(request, policy);
  if (mcpResolution) {
    return mcpResolution;
  }

  if (isShellRequest(request)) {
    return resolveShellSubject(request, workspaceDir, policy);
  }

  if (hasFileSignal(request)) {
    if (!policy.allowFiles) {
      return { ok: false, reason: "files_not_allowed" };
    }
    const fileResult = resolveFileTargetInternal(request, workspaceDir, policy.allowedRelativePaths);
    if (!fileResult.ok) {
      return fileResult;
    }
    return {
      ok: true,
      subject: {
        kind: "file",
        resolvedPath: fileResult.resolvedPath,
        relativePath: fileResult.relativePath,
      },
    };
  }

  const rawToolName = request.name;
  if (
    typeof rawToolName === "string" &&
    rawToolName.length > 0 &&
    rawToolName !== "*" &&
    rawToolName.trim() === rawToolName &&
    policy.allowedTools?.includes(rawToolName)
  ) {
    const cwdResult = resolveExplicitCwd(request, workspaceDir);
    if (cwdResult.present && !cwdResult.ok) {
      return { ok: false, reason: cwdResult.reason };
    }
    return {
      ok: true,
      subject: {
        kind: "tool",
        toolName: rawToolName,
        ...(cwdResult.present ? { cwd: cwdResult.cwd, relativeCwd: cwdResult.relativeCwd } : {}),
      },
    };
  }

  if (policy.allowFiles) {
    return { ok: false, reason: "ambiguous_path" };
  }

  return { ok: false, reason: "tool_not_allowed" };
}

function escapeMultiline(text: string): string {
  return text
    .split("\n")
    .map((line) => showControls(line))
    .join("\n");
}

function formatPermissionPrompt(
  request: DriverPermissionProposal,
  subject: SupervisedPermissionSubject,
  challenge: string,
): string {
  const lines: string[] = [
    "",
    `[permission] kind=${subject.kind} session=${showControls(request.sessionId)} tool=${showControls(request.name ?? "unknown")} id=${showControls(request.toolCallId)}`,
  ];
  if (request.title) {
    lines.push(`title: ${showControls(request.title)}`);
  }
  switch (subject.kind) {
    case "file":
      lines.push(`target: ${showControls(subject.resolvedPath)}`);
      break;
    case "shell":
      lines.push("warning: UNCONFINED SHELL EXECUTION (command can read/write outside workspace)");
      lines.push(`command: ${showControls(subject.command)}`);
      if (subject.argv) {
        lines.push(`argv: ${showControls(JSON.stringify(subject.argv))}`);
      }
      if (subject.cwd) {
        lines.push(`cwd: ${showControls(subject.cwd)}`);
      }
      break;
    case "mcp":
      lines.push(
        `mcp: server=${showControls(subject.server ?? "(unqualified)")} tool=${showControls(subject.tool)} via=${subject.via}`,
      );
      break;
    case "tool":
      lines.push(`allowedTool: ${showControls(subject.toolName)}`);
      if (subject.cwd) {
        lines.push(`cwd: ${showControls(subject.cwd)}`);
      }
      break;
  }
  if (request.content && request.content.length > 0) {
    for (const item of request.content) {
      if (item.kind === "text") {
        lines.push(`content[text]:\n${escapeMultiline(item.text)}`);
      } else {
        lines.push(`content[diff] path=${showControls(item.path)}`);
        if (item.oldText !== null) {
          lines.push(`--- old ---\n${escapeMultiline(item.oldText)}`);
        }
        lines.push(`+++ new +++\n${escapeMultiline(item.newText)}`);
      }
    }
  }
  if (request.rawInput !== undefined) {
    lines.push(`rawInput:\n${escapeMultiline(JSON.stringify(request.rawInput, null, 2))}`);
  }
  lines.push(`Approve allow_once? Enter ${challenge} to approve (anything else refuses): `);
  return lines.join("\n");
}

function emitAutoRefusal(output: TtyWritable, request: DriverPermissionProposal, reasonCode: string): void {
  if (!output.isTTY || output.destroyed || output.writableEnded) return;
  try {
    output.write(
      `[permission] auto-refused session=${showControls(request.sessionId)} tool=${showControls(request.name ?? "unknown")} id=${showControls(request.toolCallId)} reason=${showControls(reasonCode)}\n`,
    );
  } catch {}
}

function drainBufferedInput(input: Readable): void {
  if (typeof input.read === "function") {
    while (input.read() !== null) {}
  }
}

export interface SharedPermissionTimeouts {
  promptTimeoutMs: number;
  decisionTimeoutMs: number;
}

export function resolveSharedPermissionTimeouts(
  baseTimeoutMs: number | undefined,
  activeConcurrency: number,
): SharedPermissionTimeouts {
  const promptTimeoutMs = baseTimeoutMs ?? LIVE_PERMISSION_DECISION_TIMEOUT_MS;
  const factor = Number.isInteger(activeConcurrency) && activeConcurrency > 1 ? activeConcurrency : 1;
  return {
    promptTimeoutMs,
    decisionTimeoutMs: promptTimeoutMs * factor,
  };
}

function racePermissionDecisionWithAbort(
  promise: Promise<DriverPermissionDecision>,
  signals: readonly (AbortSignal | undefined)[],
): Promise<DriverPermissionDecision> {
  const active = signals.filter((sig): sig is AbortSignal => sig !== undefined);
  if (active.length === 0) return promise;
  if (active.some((sig) => sig.aborted)) {
    void promise.catch(() => {});
    return Promise.resolve({ action: "refuse", reason: "Permission supervisor aborted" });
  }
  return new Promise<DriverPermissionDecision>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      for (const sig of active) sig.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      finish(() => resolve({ action: "refuse", reason: "Permission supervisor aborted" }));
    };
    for (const sig of active) sig.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (decision) => finish(() => resolve(decision)),
      (error) => finish(() => reject(error)),
    );
  });
}

export interface TerminalPermissionSupervisorOptions {
  workspaceDir: string | ((request: DriverPermissionProposal) => string | null);
  allowedRelativePaths?: readonly string[];
  permissionPolicy?: SupervisedPermissionPolicyResolver;
  isSessionAllowed?: (request: DriverPermissionProposal) => boolean;
  permissionLock?: { run<T>(fn: () => Promise<T>): Promise<T>; isLocked?(): boolean };
  input?: TtyReadable;
  output?: TtyWritable;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function createTerminalPermissionSupervisor(
  options: TerminalPermissionSupervisorOptions,
): DriverPermissionDecisionCallback | undefined {
  const input: TtyReadable = options.input ?? process.stdin;
  const output: TtyWritable = options.output ?? process.stderr;
  if (!input.isTTY || !output.isTTY) {
    return undefined;
  }

  const timeoutMs = options.timeoutMs ?? LIVE_PERMISSION_DECISION_TIMEOUT_MS;
  let queue: Promise<void> = Promise.resolve();

  const isAborted = (requestSignal?: AbortSignal): boolean =>
    Boolean(options.signal?.aborted || requestSignal?.aborted);

  const reportAutoRefusal = (request: DriverPermissionProposal, reasonCode: string): void => {
    if (options.permissionLock?.isLocked?.()) {
      void options.permissionLock.run(async () => {
        if (!options.signal?.aborted) {
          emitAutoRefusal(output, request, reasonCode);
        }
      });
      return;
    }
    emitAutoRefusal(output, request, reasonCode);
  };

  const evaluate = async (
    request: DriverPermissionProposal,
    requestSignal?: AbortSignal,
  ): Promise<DriverPermissionDecision> => {
    if (isAborted(requestSignal)) {
      return { action: "refuse", reason: "Permission supervisor aborted" };
    }

    if (options.isSessionAllowed && !options.isSessionAllowed(request)) {
      reportAutoRefusal(request, "session_not_allowed");
      return { action: "refuse", reason: "Session is not permitted to approve this request" };
    }

    const allowOnce = selectAllowOnceOption(request.options);
    if (!allowOnce) {
      reportAutoRefusal(request, "no_allow_once");
      return { action: "refuse", reason: "No allow_once permission option available" };
    }

    const workspaceDir =
      typeof options.workspaceDir === "function" ? options.workspaceDir(request) : options.workspaceDir;
    if (!workspaceDir) {
      reportAutoRefusal(request, "no_workspace");
      return { action: "refuse", reason: "No workspace directory available for permission target" };
    }

    let resolvedPolicy: SupervisedPermissionPolicy;
    if (options.permissionPolicy === undefined) {
      resolvedPolicy = {
        allowFiles: true,
        ...(options.allowedRelativePaths ? { allowedRelativePaths: options.allowedRelativePaths } : {}),
      };
    } else {
      const candidate =
        typeof options.permissionPolicy === "function" ? options.permissionPolicy(request) : options.permissionPolicy;
      if (candidate === null) {
        reportAutoRefusal(request, "policy_denied");
        return { action: "refuse", reason: "Permission request rejected by supervisor policy" };
      }
      resolvedPolicy =
        candidate.allowFiles === true && candidate.allowedRelativePaths === undefined && options.allowedRelativePaths
          ? { ...candidate, allowedRelativePaths: options.allowedRelativePaths }
          : candidate;
    }

    const resolution = resolveSupervisedPermissionSubject(request, workspaceDir, resolvedPolicy);
    if (!resolution.ok) {
      reportAutoRefusal(request, resolution.reason);
      return { action: "refuse", reason: `Rejected permission target: ${resolution.reason}` };
    }

    if (isAborted(requestSignal)) {
      return { action: "refuse", reason: "Permission supervisor aborted" };
    }

    const promptUser = async (): Promise<DriverPermissionDecision> => {
      if (isAborted(requestSignal)) {
        return { action: "refuse", reason: "Permission supervisor aborted" };
      }
      if (input.destroyed || input.readableEnded) {
        emitAutoRefusal(output, request, "input_closed");
        return { action: "refuse", reason: "Terminal input closed before permission decision" };
      }

      drainBufferedInput(input);
      const challenge = crypto.randomBytes(3).toString("hex");
      const wasFlowing = input.readableFlowing === true;

      return await new Promise<DriverPermissionDecision>((resolve) => {
        let buffer = "";
        let settled = false;

        const finish = (decision: DriverPermissionDecision) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.removeListener("data", onData);
          input.removeListener("end", onClose);
          input.removeListener("close", onClose);
          input.removeListener("error", onClose);
          options.signal?.removeEventListener("abort", onAbort);
          requestSignal?.removeEventListener("abort", onAbort);
          if (!wasFlowing) {
            input.pause?.();
            input.unref?.();
          }
          resolve(decision);
        };

        const onData = (chunk: Buffer | string) => {
          buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const nl = buffer.indexOf("\n");
          if (nl === -1) return;
          const answer = buffer.slice(0, nl).replace(/\r$/, "").trim().toLowerCase();
          if (answer === challenge) {
            finish({ action: "approve", optionId: allowOnce.optionId });
          } else {
            finish({ action: "refuse", reason: "Permission request refused by terminal supervisor" });
          }
        };

        const onClose = () => {
          finish({ action: "refuse", reason: "Terminal input closed before permission decision" });
        };

        const onAbort = () => {
          finish({ action: "refuse", reason: "Permission supervisor aborted" });
        };

        const timer = setTimeout(() => {
          finish({ action: "refuse", reason: `Terminal permission prompt timed out after ${timeoutMs}ms` });
        }, timeoutMs);
        timer.unref?.();

        input.on("data", onData);
        input.once("end", onClose);
        input.once("close", onClose);
        input.once("error", onClose);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        requestSignal?.addEventListener("abort", onAbort, { once: true });
        if (!wasFlowing) {
          input.ref?.();
        }
        input.resume?.();
        try {
          output.write(formatPermissionPrompt(request, resolution.subject, challenge));
        } catch {
          finish({ action: "refuse", reason: "Terminal output closed before permission decision" });
        }
      });
    };

    return options.permissionLock
      ? await racePermissionDecisionWithAbort(options.permissionLock.run(promptUser), [options.signal, requestSignal])
      : await promptUser();
  };

  return (request, requestSignal) => {
    if (isAborted(requestSignal)) {
      return Promise.resolve({ action: "refuse", reason: "Permission supervisor aborted" });
    }
    const run = queue.then(() => evaluate(request, requestSignal));
    queue = run.then(
      () => {},
      () => {},
    );
    return racePermissionDecisionWithAbort(run, [options.signal, requestSignal]);
  };
}

export interface LiveDriverBuildOptions extends SessionDriverOptions {
  workspaceDir?: string | ((request: DriverPermissionProposal) => string | null);
  allowedRelativePaths?: readonly string[];
  permissionPolicy?: SupervisedPermissionPolicyResolver;
  isSessionAllowed?: (request: DriverPermissionProposal) => boolean;
  permissionLock?: { run<T>(fn: () => Promise<T>): Promise<T>; isLocked?(): boolean };
  permissionPromptTimeoutMs?: number;
  input?: TtyReadable;
  output?: TtyWritable;
  supervisorSignal?: AbortSignal;
  onPermissionDecision?: (request: DriverPermissionProposal, decision: DriverPermissionDecision) => void;
}

export function createDisabledQuotaManager(): QuotaManager {
  return new QuotaManager({
    configStore: createInMemoryConfigStore({ quotaEnabled: false }),
  });
}

export function buildLiveDriverOptions(options: LiveDriverBuildOptions = {}): SessionDriverOptions {
  const {
    workspaceDir,
    allowedRelativePaths,
    permissionPolicy,
    isSessionAllowed,
    permissionLock,
    permissionPromptTimeoutMs,
    input,
    output,
    supervisorSignal,
    onPermissionDecision,
    bounds,
    bootstrapDeps,
    onPermissionRequest,
    ...rest
  } = options;

  const resolvedWorkspace = workspaceDir ?? rest.cwd;
  const baseSupervisor =
    onPermissionRequest ??
    (resolvedWorkspace
      ? createTerminalPermissionSupervisor({
          workspaceDir: resolvedWorkspace,
          ...(allowedRelativePaths ? { allowedRelativePaths } : {}),
          ...(permissionPolicy !== undefined ? { permissionPolicy } : {}),
          ...(isSessionAllowed ? { isSessionAllowed } : {}),
          ...(permissionLock ? { permissionLock } : {}),
          ...(input ? { input } : {}),
          ...(output ? { output } : {}),
          ...(supervisorSignal ? { signal: supervisorSignal } : {}),
          timeoutMs:
            permissionPromptTimeoutMs ?? bounds?.permissionDecisionTimeoutMs ?? LIVE_PERMISSION_DECISION_TIMEOUT_MS,
        })
      : undefined);

  const supervisor: DriverPermissionDecisionCallback | undefined =
    baseSupervisor && onPermissionDecision
      ? async (request, signal) => {
          const decision = await baseSupervisor(request, signal);
          onPermissionDecision(request, decision);
          return decision;
        }
      : baseSupervisor;

  return {
    ...rest,
    bounds: {
      waitTimeoutMs: LIVE_WAIT_TIMEOUT_MS,
      permissionDecisionTimeoutMs: LIVE_PERMISSION_DECISION_TIMEOUT_MS,
      ...bounds,
    },
    bootstrapDeps: {
      ...bootstrapDeps,
      quotaManager: bootstrapDeps?.quotaManager ?? createDisabledQuotaManager(),
    },
    ...(supervisor ? { onPermissionRequest: supervisor } : {}),
  };
}

export async function withLiveDriver<T>(
  options: LiveDriverBuildOptions,
  fn: (driver: SessionDriver, started: DriverStartResult) => Promise<T>,
): Promise<T> {
  const supervisorAbort = new AbortController();
  const signal = options.supervisorSignal
    ? AbortSignal.any([options.supervisorSignal, supervisorAbort.signal])
    : supervisorAbort.signal;
  const driver = createSessionDriver(buildLiveDriverOptions({ ...options, supervisorSignal: signal }));
  try {
    const started = await driver.start();
    return await fn(driver, started);
  } finally {
    supervisorAbort.abort();
    await driver.stop({ reason: "stop" }).catch(() => {});
  }
}
