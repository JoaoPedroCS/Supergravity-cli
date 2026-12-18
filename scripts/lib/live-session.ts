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
const SHELL_TOOL_RE = /(?:^|[^a-z0-9])(run_command|shell|bash|sh|zsh|powershell|cmd|exec|terminal)(?:$|[^a-z0-9])/i;

export type PermissionTargetResult =
  | { ok: true; resolvedPath: string; relativePath: string }
  | {
      ok: false;
      reason: "shell_not_inferred" | "ambiguous_path" | "escaping_path" | "linked_path" | "disallowed_path";
    };

function extractCandidatePaths(request: DriverPermissionProposal): { paths: string[]; isShell: boolean } {
  const found: string[] = [];
  let isShell = false;

  const toolLabel = `${request.name ?? ""} ${request.title ?? ""}`;
  if (SHELL_TOOL_RE.test(toolLabel)) {
    isShell = true;
  }

  if (request.content) {
    for (const item of request.content) {
      if (item.kind === "diff" && item.path.trim()) {
        found.push(item.path.trim());
      }
    }
  }

  if (isRecord(request.rawInput)) {
    for (const [key, value] of Object.entries(request.rawInput)) {
      if (typeof value !== "string" || !value.trim()) continue;
      const lower = key.toLowerCase();
      if (SHELL_INPUT_KEYS.has(lower)) {
        isShell = true;
      }
      if (PATH_INPUT_KEYS.has(lower)) {
        found.push(value.trim());
      }
    }
  }

  return { paths: found, isShell };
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

function hasSymlinkComponent(targetPath: string, rootDir: string): boolean {
  const relative = path.relative(rootDir, targetPath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = rootDir;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export function resolvePermissionTarget(
  request: DriverPermissionProposal,
  workspaceDir: string,
  options?: { allowedRelativePaths?: readonly string[] },
): PermissionTargetResult {
  const { paths, isShell } = extractCandidatePaths(request);
  if (isShell) {
    return { ok: false, reason: "shell_not_inferred" };
  }
  if (paths.length === 0) {
    return { ok: false, reason: "ambiguous_path" };
  }

  const unresolvedWorkspace = path.resolve(workspaceDir);
  const realWorkspace = fs.realpathSync(unresolvedWorkspace);
  const uniqueResolved = new Set(
    paths.map((rawPath) => normalizeCandidatePath(rawPath, unresolvedWorkspace, realWorkspace)),
  );
  if (uniqueResolved.size !== 1) {
    return { ok: false, reason: "ambiguous_path" };
  }

  const resolvedPath = [...uniqueResolved][0]!;

  if (!isResolvedPathUnderRoot(resolvedPath, realWorkspace)) {
    return { ok: false, reason: "escaping_path" };
  }

  if (resolvedPath === realWorkspace) {
    return { ok: false, reason: "ambiguous_path" };
  }

  if (hasSymlinkComponent(resolvedPath, realWorkspace)) {
    return { ok: false, reason: "linked_path" };
  }

  let existingParent = path.dirname(resolvedPath);
  while (existingParent !== path.dirname(existingParent) && !fs.existsSync(existingParent)) {
    existingParent = path.dirname(existingParent);
  }
  try {
    const realParent = fs.realpathSync(existingParent);
    if (!isResolvedPathUnderRoot(realParent, realWorkspace)) {
      return { ok: false, reason: "escaping_path" };
    }
  } catch {
    return { ok: false, reason: "escaping_path" };
  }

  const relativePath = path.relative(realWorkspace, resolvedPath);
  if (options?.allowedRelativePaths && !options.allowedRelativePaths.includes(relativePath)) {
    return { ok: false, reason: "disallowed_path" };
  }

  return { ok: true, resolvedPath, relativePath };
}

function escapeMultiline(text: string): string {
  return text
    .split("\n")
    .map((line) => showControls(line))
    .join("\n");
}

function formatPermissionPrompt(
  request: DriverPermissionProposal,
  target: PermissionTargetResult,
  challenge: string,
): string {
  const lines: string[] = [
    "",
    `[permission] session=${showControls(request.sessionId)} tool=${showControls(request.name ?? "unknown")} id=${showControls(request.toolCallId)}`,
  ];
  if (request.title) {
    lines.push(`title: ${showControls(request.title)}`);
  }
  lines.push(target.ok ? `target: ${showControls(target.resolvedPath)}` : `target: REJECTED (${target.reason})`);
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

function drainBufferedInput(input: Readable): void {
  if (typeof input.read === "function") {
    while (input.read() !== null) {}
  }
}

export interface TerminalPermissionSupervisorOptions {
  workspaceDir: string | ((request: DriverPermissionProposal) => string | null);
  allowedRelativePaths?: readonly string[];
  isSessionAllowed?: (request: DriverPermissionProposal) => boolean;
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

  const evaluate = async (request: DriverPermissionProposal): Promise<DriverPermissionDecision> => {
    if (options.signal?.aborted) {
      return { action: "refuse", reason: "Permission supervisor aborted" };
    }

    if (options.isSessionAllowed && !options.isSessionAllowed(request)) {
      return { action: "refuse", reason: "Session is not permitted to approve this request" };
    }

    const allowOnce = selectAllowOnceOption(request.options);
    if (!allowOnce) {
      return { action: "refuse", reason: "No allow_once permission option available" };
    }

    const workspaceDir =
      typeof options.workspaceDir === "function" ? options.workspaceDir(request) : options.workspaceDir;
    if (!workspaceDir) {
      return { action: "refuse", reason: "No workspace directory available for permission target" };
    }

    const target = resolvePermissionTarget(
      request,
      workspaceDir,
      options.allowedRelativePaths ? { allowedRelativePaths: options.allowedRelativePaths } : undefined,
    );
    if (!target.ok) {
      return { action: "refuse", reason: `Rejected permission target: ${target.reason}` };
    }

    if (input.destroyed || input.readableEnded) {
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
      if (!wasFlowing) {
        input.ref?.();
      }
      input.resume?.();
      try {
        output.write(formatPermissionPrompt(request, target, challenge));
      } catch {
        finish({ action: "refuse", reason: "Terminal output closed before permission decision" });
      }
    });
  };

  return (request) => {
    const run = queue.then(() => evaluate(request));
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  };
}

export interface LiveDriverBuildOptions extends SessionDriverOptions {
  workspaceDir?: string | ((request: DriverPermissionProposal) => string | null);
  allowedRelativePaths?: readonly string[];
  isSessionAllowed?: (request: DriverPermissionProposal) => boolean;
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
    isSessionAllowed,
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
          ...(isSessionAllowed ? { isSessionAllowed } : {}),
          ...(input ? { input } : {}),
          ...(output ? { output } : {}),
          ...(supervisorSignal ? { signal: supervisorSignal } : {}),
          timeoutMs: bounds?.permissionDecisionTimeoutMs ?? LIVE_PERMISSION_DECISION_TIMEOUT_MS,
        })
      : undefined);

  const supervisor: DriverPermissionDecisionCallback | undefined =
    baseSupervisor && onPermissionDecision
      ? async (request) => {
          const decision = await baseSupervisor(request);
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
