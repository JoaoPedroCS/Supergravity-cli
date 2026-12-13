import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import { scrubBridgePayload } from "./debug-log.js";
import { isOrchestratorModel } from "../domain/models.js";
import { errorMessage, isRecord, nonEmptyString } from "../util/guards.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_SERVER_NAME = "supergravity-orchestrator";
const MCP_SERVER_VERSION = "0.1.0";
const MAX_UNAUTH_BUFFER_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 1024 * 1024;

export const DELEGATE_TASK_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type DelegateTaskEffort = (typeof DELEGATE_TASK_EFFORTS)[number];

export interface DelegateTaskArgs {
  task: string;
  session_id?: string;
  model?: string;
  effort?: DelegateTaskEffort;
}

export interface DelegateTaskResult {
  status: string;
  [key: string]: unknown;
}

export interface DelegateTaskToolOptions {
  builderModel: string;
  builderEffort: string;
  maxParallel: number;
  availableModels: readonly string[];
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties: false;
  };
}

export type McpToolCallOutcome =
  | "ok"
  | "error"
  | "cancelled"
  | "escalated"
  | "completed-with-error"
  | "invalid-arguments"
  | "unknown-tool"
  | "handler-threw";

/**
 * What the bridge saw, for the `--debug` log and the attachment facts. `connection` numbers
 * each socket; `id` is the slot or session id the shim authenticated with. Never the token.
 */
export type McpBridgeEvent =
  | { event: "connect"; connection: number; status: "ok"; id: string }
  | { event: "connect"; connection: number; status: "rejected" }
  | {
      event: "initialize";
      connection: number;
      id: string;
      protocolVersion?: unknown;
      clientInfo?: unknown;
      capabilities?: unknown;
    }
  | { event: "tools/list"; connection: number; id: string }
  | {
      event: "tools/call";
      connection: number;
      id: string;
      tool: string;
      argumentKeys: string[];
      outcome: McpToolCallOutcome;
    }
  | { event: "list_changed"; clients: number }
  | { event: "disconnect"; connection: number; id?: string };

export interface OrchestratorMcpServerOptions {
  toolOptions: DelegateTaskToolOptions;
  onDelegateTask: (parentSessionId: string, args: DelegateTaskArgs) => Promise<DelegateTaskResult> | DelegateTaskResult;
  /** Optional sink for bridge events; a throwing sink never affects the bridge. */
  onEvent?: (event: McpBridgeEvent) => void;
  /** Called with each newly issued per-session token before it is handed out, for redaction. */
  onTokenIssued?: (token: string) => void;
}

interface ClientConnectionState {
  socket: net.Socket;
  connection: number;
  authenticated: boolean;
  sessionId: string;
  buffer: string;
}

const ALLOWED_DELEGATE_ARG_KEYS = new Set(["task", "session_id", "model", "effort"]);

export const HYDROGEN_MODEL_RE = /(?:^|[-_.\s])hydrogen(?:$|[-_.\s])/i;
const NEON_MODEL_RE = /(?:^|[-_.\s])neon(?:$|[-_.\s])/i;

function resolveGuideModelId(models: readonly string[], pattern: RegExp, fallback: string): string {
  return models.find((id) => pattern.test(id)) ?? fallback;
}

export function buildDelegateTaskTool(options: DelegateTaskToolOptions): McpToolDefinition {
  const builderModels = options.availableModels.filter((id) => !isOrchestratorModel(id));
  const modelProperty: Record<string, unknown> = {
    type: "string",
    description: "Optional override; defaults to configured Builder model.",
  };
  if (builderModels.length > 0) {
    modelProperty.enum = builderModels;
  }

  const hydro = resolveGuideModelId(builderModels, HYDROGEN_MODEL_RE, "gemini-4-hydrogen");
  const neon = resolveGuideModelId(builderModels, NEON_MODEL_RE, "gemini-4-neon");
  const routingGuide = [
    "Builder routing (if user didn't specify; pick lowest tier that finishes in one pass; require concise digests only: files, findings, verification):",
    `- ${hydro} (low): grep, file discovery, log/test triage, large cold-cache summaries.`,
    `- ${hydro} (medium): input-heavy mechanical work, boilerplate, docs, bulk edits/extraction.`,
    `- ${neon} (low): lightweight judgment, codebase Q&A, quick triage, small intuitive fixes.`,
    `- ${hydro} (high): pre-planned implementation, unit tests, scoped multi-file edits (exact spec).`,
    `- ${neon} (medium): ambiguous specs, cross-module features, non-trivial debugging.`,
    `- ${neon} (high): complex refactors, architecture, hard root-cause debugging.`,
    `- ${neon} (xhigh): last resort only after ${neon} (high) fails.`,
    `Rules: hydro-med (large/cold-cache input) vs neon-low (judgment); hydro-high (exact spec) vs neon-med (debugging or uncertain path); never use ${hydro} (xhigh) — escalate to ${neon} (medium); escalate on failure only; lean context (minimal paths/constraints; Neon input costs 2x Hydrogen).`,
  ].join("\n");

  return {
    name: "delegate_task",
    description: `Delegate multi-file coding or test loops to a Builder (default: ${options.builderModel}/${options.builderEffort}). Use delegate_task instead of invoke_subagent to hand work to a Builder. Call invoke_subagent only when the user explicitly asks for a native subagent. Handle tiny 1-file edits yourself. Max parallel: ${options.maxParallel}. Pass session_id only for immediate follow-ups on the same files; omit for new tasks.\n${routingGuide}`,
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained goal, target file paths, and verification command.",
        },
        session_id: {
          type: "string",
          description: "Optional warm Builder ID from a recent result for quick follow-up fixes.",
        },
        model: modelProperty,
        effort: {
          type: "string",
          enum: [...DELEGATE_TASK_EFFORTS],
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  };
}

function isDelegateTaskEffort(value: unknown): value is DelegateTaskEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function parseDelegateTaskArgs(raw: unknown): { ok: true; value: DelegateTaskArgs } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "arguments must be an object" };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_DELEGATE_ARG_KEYS.has(key)) {
      return { ok: false, error: `unexpected argument: ${key}` };
    }
  }
  if (typeof raw.task !== "string" || raw.task.trim().length === 0) {
    return { ok: false, error: "task must be a non-empty string" };
  }

  const parsed: DelegateTaskArgs = { task: raw.task };

  if (raw.session_id !== undefined) {
    const sid = nonEmptyString(raw.session_id);
    if (!sid) {
      return { ok: false, error: "session_id must be a non-empty string" };
    }
    parsed.session_id = sid;
  }

  if (raw.model !== undefined) {
    const model = nonEmptyString(raw.model);
    if (!model) {
      return { ok: false, error: "model must be a non-empty string" };
    }
    parsed.model = model;
  }

  if (raw.effort !== undefined) {
    if (!isDelegateTaskEffort(raw.effort)) {
      return { ok: false, error: "effort must be one of: low, medium, high, xhigh" };
    }
    parsed.effort = raw.effort;
  }

  return { ok: true, value: parsed };
}

/** The log outcome of a Builder result: only a clean completion is `ok`. */
export function delegateResultOutcome(result: DelegateTaskResult): McpToolCallOutcome {
  if (result.status === "error") return "error";
  if (result.status === "cancelled") return "cancelled";
  if (result.status === "escalated") return "escalated";
  if (result.last_error !== undefined && result.last_error !== null) return "completed-with-error";
  return "ok";
}

function timingSafeTokenMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function resolveShimCommandArgs(): string[] {
  const currentFile = fileURLToPath(import.meta.url);
  const isTs = currentFile.endsWith(".ts");
  const shimPath = path.join(path.dirname(currentFile), isTs ? "mcp-shim.ts" : "mcp-shim.js");
  if (!isTs) {
    return [shimPath];
  }
  try {
    const tsxUrl = import.meta.resolve("tsx");
    return ["--import", tsxUrl, shimPath];
  } catch {
    return [shimPath];
  }
}

export class OrchestratorMcpServer {
  private readonly signingKey = crypto.randomBytes(32);
  /** All issued tokens, kept forever (even after revocation) so echoes and logs stay scrubbed. */
  private readonly secrets = new Set<string>();
  private readonly issuedSessions = new Set<string>();
  private readonly onDelegateTask: OrchestratorMcpServerOptions["onDelegateTask"];
  private readonly onEvent: OrchestratorMcpServerOptions["onEvent"];
  private readonly onTokenIssued: OrchestratorMcpServerOptions["onTokenIssued"];
  private connectionSeq = 0;
  private readonly clients = new Set<ClientConnectionState>();
  private readonly sessionAliases = new Map<string, string>();
  private toolOptions: DelegateTaskToolOptions;
  private serializedTool: string;
  private server: net.Server | null = null;
  private startPromise: Promise<number> | null = null;
  private port: number | null = null;
  private closed = false;

  constructor(options: OrchestratorMcpServerOptions) {
    this.toolOptions = {
      ...options.toolOptions,
      availableModels: [...options.toolOptions.availableModels],
    };
    this.serializedTool = JSON.stringify(buildDelegateTaskTool(this.toolOptions));
    this.onDelegateTask = options.onDelegateTask;
    this.onEvent = options.onEvent;
    this.onTokenIssued = options.onTokenIssued;
  }

  private deriveToken(sessionId: string): string {
    return crypto.createHmac("sha256", this.signingKey).update(sessionId).digest("hex");
  }

  /** Issue (and register for redaction) the per-session token for `sessionId`. */
  issueToken(sessionId: string): string {
    const token = this.deriveToken(sessionId);
    this.issuedSessions.add(sessionId);
    this.secrets.add(token);
    if (this.onTokenIssued) {
      try {
        this.onTokenIssued(token);
      } catch {
        // Diagnostics never interrupt token issuance.
      }
    }
    return token;
  }

  private emit(event: McpBridgeEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // Diagnostics never interrupt the bridge.
    }
  }

  async start(): Promise<number> {
    if (this.closed) {
      throw new Error("OrchestratorMcpServer is closed");
    }
    if (this.port !== null) {
      return this.port;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const promise = this.startListening();
    this.startPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private async startListening(): Promise<number> {
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      this.handleConnection(socket);
    });
    this.server = server;

    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = () => {
          server.off("error", onError);
          server.off("close", onClose);
          resolve();
        };
        const onError = (err: Error) => {
          server.off("listening", onListening);
          server.off("close", onClose);
          reject(err);
        };
        const onClose = () => {
          server.off("listening", onListening);
          server.off("error", onError);
          reject(new Error("OrchestratorMcpServer is closed"));
        };
        server.once("listening", onListening);
        server.once("error", onError);
        server.once("close", onClose);
        server.listen(0, "127.0.0.1");
      });
    } catch (err) {
      if (this.server === server) {
        this.server = null;
      }
      throw err;
    }

    if (this.closed) {
      if (this.server === server) {
        this.server = null;
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      throw new Error("OrchestratorMcpServer is closed");
    }

    const address = server.address();
    if (!address || typeof address === "string") {
      await this.close();
      throw new Error("Failed to resolve OrchestratorMcpServer TCP port");
    }
    this.port = address.port;
    return this.port;
  }

  getPort(): number {
    if (this.port === null) {
      throw new Error("OrchestratorMcpServer is not started");
    }
    return this.port;
  }

  updateToolOptions(patch: Partial<DelegateTaskToolOptions>): boolean {
    const next: DelegateTaskToolOptions = {
      builderModel: patch.builderModel ?? this.toolOptions.builderModel,
      builderEffort: patch.builderEffort ?? this.toolOptions.builderEffort,
      maxParallel: patch.maxParallel ?? this.toolOptions.maxParallel,
      availableModels: patch.availableModels ? [...patch.availableModels] : this.toolOptions.availableModels,
    };
    const nextSerialized = JSON.stringify(buildDelegateTaskTool(next));
    if (nextSerialized === this.serializedTool) {
      return false;
    }
    this.toolOptions = next;
    this.serializedTool = nextSerialized;
    this.notifyToolsChanged();
    return true;
  }

  notifyToolsChanged(): void {
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n`;
    let clients = 0;
    for (const client of this.clients) {
      if (client.authenticated && !client.socket.destroyed && !client.socket.writableEnded) {
        client.socket.write(payload);
        clients += 1;
      }
    }
    this.emit({ event: "list_changed", clients });
  }

  bindSession(aliasId: string, realSessionId: string): void {
    this.sessionAliases.set(aliasId, realSessionId);
  }

  clearSessionBindings(): void {
    this.issuedSessions.clear();
    this.sessionAliases.clear();
    for (const client of this.clients) {
      client.socket.destroy();
    }
  }

  unbindSession(id: string): void {
    const revoked = new Set<string>([id]);
    for (const [alias, real] of this.sessionAliases.entries()) {
      if (real === id || alias === id) {
        revoked.add(alias);
        this.sessionAliases.delete(alias);
      }
    }
    for (const sid of revoked) {
      this.issuedSessions.delete(sid);
    }
    for (const client of this.clients) {
      if (client.authenticated && revoked.has(client.sessionId)) {
        client.socket.destroy();
      }
    }
  }

  buildMcpServerEntry(parentSessionId: string): McpServerStdio {
    const port = this.getPort();
    const token = this.issueToken(parentSessionId);
    return {
      name: MCP_SERVER_NAME,
      command: process.execPath,
      args: resolveShimCommandArgs(),
      env: [
        { name: "SUPERGRAVITY_MCP_PORT", value: String(port) },
        { name: "SUPERGRAVITY_MCP_TOKEN", value: token },
        { name: "SUPERGRAVITY_PARENT_SESSION_ID", value: parentSessionId },
      ],
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const client of this.clients) {
      client.socket.destroy();
    }
    this.clients.clear();
    this.issuedSessions.clear();
    this.sessionAliases.clear();

    const server = this.server;
    this.server = null;
    this.port = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private handleConnection(socket: net.Socket): void {
    socket.setNoDelay(true);
    socket.setEncoding("utf8");

    this.connectionSeq += 1;
    const state: ClientConnectionState = {
      socket,
      connection: this.connectionSeq,
      authenticated: false,
      sessionId: "",
      buffer: "",
    };
    this.clients.add(state);

    const cleanup = () => {
      this.clients.delete(state);
      this.emit({
        event: "disconnect",
        connection: state.connection,
        ...(state.authenticated ? { id: state.sessionId } : {}),
      });
    };
    socket.once("close", cleanup);
    socket.once("error", () => {
      socket.destroy();
    });

    let pending = 0;
    let inputEnded = false;
    const endWhenDrained = () => {
      if (inputEnded && pending === 0) socket.end();
    };
    socket.on("end", () => {
      inputEnded = true;
      endWhenDrained();
    });

    socket.on("data", (chunk: string) => {
      state.buffer += chunk;
      let start = 0;
      while (true) {
        const newline = state.buffer.indexOf("\n", start);
        const limit = state.authenticated ? MAX_MESSAGE_BYTES : MAX_UNAUTH_BUFFER_BYTES;
        const frame = newline === -1 ? state.buffer.slice(start) : state.buffer.slice(start, newline);
        if (Buffer.byteLength(frame) > limit) {
          socket.destroy();
          return;
        }
        if (newline === -1) {
          state.buffer = frame;
          return;
        }
        start = newline + 1;
        const line = frame.trim();
        if (!line) continue;

        if (!state.authenticated) {
          if (!this.authenticate(state, line)) {
            this.emit({ event: "connect", connection: state.connection, status: "rejected" });
            socket.destroy();
            return;
          }
          this.emit({ event: "connect", connection: state.connection, status: "ok", id: state.sessionId });
          continue;
        }

        pending += 1;
        void this.handleJsonRpcLine(state, line)
          .catch(() => socket.destroy())
          .finally(() => {
            pending -= 1;
            endWhenDrained();
          });
      }
    });
  }

  private authenticate(state: ClientConnectionState, line: string): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isRecord(parsed) || parsed.type !== "auth") {
      return false;
    }
    const token = nonEmptyString(parsed.token);
    const sessionId = nonEmptyString(parsed.sessionId);
    if (!token || !sessionId || !this.issuedSessions.has(sessionId)) {
      return false;
    }
    if (!timingSafeTokenMatch(this.deriveToken(sessionId), token)) {
      return false;
    }
    state.authenticated = true;
    state.sessionId = scrubBridgePayload(sessionId, this.secrets);
    return true;
  }

  private sendJson(socket: net.Socket, payload: Record<string, unknown>): void {
    if (!socket.destroyed && !socket.writableEnded) {
      socket.write(`${JSON.stringify(scrubBridgePayload(payload, this.secrets))}\n`);
    }
  }

  private sendResult(socket: net.Socket, id: string | number | null, result: unknown): void {
    this.sendJson(socket, { jsonrpc: "2.0", id, result });
  }

  private sendError(socket: net.Socket, id: string | number | null, code: number, message: string): void {
    this.sendJson(socket, { jsonrpc: "2.0", id, error: { code, message } });
  }

  private async handleJsonRpcLine(state: ClientConnectionState, line: string): Promise<void> {
    if (!this.issuedSessions.has(state.sessionId)) {
      state.socket.destroy();
      return;
    }
    let message: unknown;
    try {
      message = scrubBridgePayload(JSON.parse(line) as unknown, this.secrets);
    } catch {
      this.sendError(state.socket, null, -32700, "Parse error");
      return;
    }

    if (!isRecord(message) || typeof message.method !== "string") {
      return;
    }

    const hasId = message.id !== undefined;
    const id =
      typeof message.id === "string" || typeof message.id === "number" || message.id === null ? message.id : null;

    if (message.method === "notifications/initialized") {
      return;
    }

    if (message.method === "initialize") {
      const params = isRecord(message.params) ? message.params : {};
      this.emit({
        event: "initialize",
        connection: state.connection,
        id: state.sessionId,
        ...("protocolVersion" in params ? { protocolVersion: params.protocolVersion } : {}),
        ...("clientInfo" in params ? { clientInfo: params.clientInfo } : {}),
        ...("capabilities" in params ? { capabilities: params.capabilities } : {}),
      });
      if (hasId) {
        this.sendResult(state.socket, id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        });
      }
      return;
    }

    if (message.method === "ping") {
      if (hasId) {
        this.sendResult(state.socket, id, {});
      }
      return;
    }

    if (message.method === "tools/list") {
      if (!hasId) return;
      if (message.jsonrpc !== "2.0" || (typeof id !== "string" && !Number.isSafeInteger(id))) {
        this.sendError(state.socket, id, -32600, "Invalid tools/list request");
        return;
      }
      const params = message.params;
      if (
        params !== undefined &&
        (!isRecord(params) ||
          (params.cursor !== undefined && typeof params.cursor !== "string") ||
          (params._meta !== undefined && !isRecord(params._meta)))
      ) {
        this.sendError(state.socket, id, -32602, "Invalid tools/list parameters");
        return;
      }
      this.sendResult(state.socket, id, { tools: [buildDelegateTaskTool(this.toolOptions)] });
      this.emit({ event: "tools/list", connection: state.connection, id: state.sessionId });
      return;
    }

    if (message.method === "tools/call") {
      const params = isRecord(message.params) ? message.params : null;
      const toolName = params ? nonEmptyString(params.name) : undefined;
      const callEvent = (outcome: McpToolCallOutcome) =>
        this.emit({
          event: "tools/call",
          connection: state.connection,
          id: state.sessionId,
          tool: toolName ?? "",
          argumentKeys: isRecord(params?.arguments) ? Object.keys(params.arguments) : [],
          outcome,
        });
      if (toolName !== "delegate_task") {
        callEvent("unknown-tool");
        if (hasId) {
          this.sendError(state.socket, id, -32602, `Unknown tool: ${toolName ?? ""}`);
        }
        return;
      }

      const validated = parseDelegateTaskArgs(params?.arguments);
      if (!validated.ok) {
        callEvent("invalid-arguments");
        if (hasId) {
          this.sendError(state.socket, id, -32602, `Invalid arguments: ${validated.error}`);
        }
        return;
      }

      const parentSessionId = this.sessionAliases.get(state.sessionId);
      if (!parentSessionId) {
        callEvent("handler-threw");
        if (hasId) {
          this.sendError(state.socket, id, -32000, "Session is not bound");
        }
        return;
      }

      try {
        const result = await this.onDelegateTask(parentSessionId, validated.value);
        callEvent(delegateResultOutcome(result));
        if (hasId) {
          this.sendResult(state.socket, id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            ...(result.status === "error" ? { isError: true } : {}),
          });
        }
      } catch (err) {
        callEvent("handler-threw");
        if (hasId) {
          this.sendResult(state.socket, id, {
            content: [
              {
                type: "text",
                text: JSON.stringify({ status: "error", error: errorMessage(err) }),
              },
            ],
            isError: true,
          });
        }
      }
      return;
    }

    if (hasId) {
      this.sendError(state.socket, id, -32601, `Method not found: ${message.method}`);
    }
  }
}
