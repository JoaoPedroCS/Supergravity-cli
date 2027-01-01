import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerStdio } from "@agentclientprotocol/sdk/unstable";
import {
  parseSessionId,
  parseSlotId,
  parseTaskId,
  type PlannerSessionId,
  type SessionId,
  type SlotId,
  type TaskId,
} from "../domain/ids.js";
import { scrubBridgePayload } from "./debug-log.js";
import { errorMessage, isRecord, nonEmptyString } from "../util/guards.js";
import {
  buildDelegateTaskTool,
  buildOrchestratorTools,
  buildTaskCancelTool,
  buildTaskStatusTool,
  DELEGATE_TASK_EFFORTS,
  DELEGATE_TASK_MODES,
  delegateResultOutcome,
  HYDROGEN_MODEL_RE,
  parseDelegateTaskArgs,
  parseTaskIdArgs,
  type DelegateTaskArgs,
  type DelegateTaskEffort,
  type DelegateTaskMode,
  type DelegateTaskResult,
  type DelegateTaskToolOptions,
  type McpToolCallOutcome,
  type McpToolDefinition,
  type TaskCancelArgs,
  type TaskStatusArgs,
} from "./mcp-tools.js";

export {
  buildDelegateTaskTool,
  buildOrchestratorTools,
  buildTaskCancelTool,
  buildTaskStatusTool,
  DELEGATE_TASK_EFFORTS,
  DELEGATE_TASK_MODES,
  delegateResultOutcome,
  HYDROGEN_MODEL_RE,
  type DelegateTaskArgs,
  type DelegateTaskEffort,
  type DelegateTaskMode,
  type DelegateTaskResult,
  type DelegateTaskToolOptions,
  type McpToolCallOutcome,
  type McpToolDefinition,
  type TaskCancelArgs,
  type TaskStatusArgs,
};

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_SERVER_NAME = "supergravity-orchestrator";
const MCP_SERVER_VERSION = "0.1.0";
const MAX_UNAUTH_BUFFER_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 1024 * 1024;

export type McpBridgeEvent =
  | { event: "connect"; connection: number; status: "ok"; id: SlotId; parentSessionId?: PlannerSessionId }
  | { event: "connect"; connection: number; status: "rejected" }
  | {
      event: "initialize";
      connection: number;
      id: SlotId;
      parentSessionId?: PlannerSessionId;
      protocolVersion?: unknown;
      answeredProtocolVersion?: string;
      clientInfo?: unknown;
      capabilities?: unknown;
    }
  | { event: "tools/list"; connection: number; id: SlotId; parentSessionId?: PlannerSessionId; toolNames?: string[] }
  | {
      event: "tools/call";
      connection: number;
      id: SlotId;
      parentSessionId?: PlannerSessionId;
      tool: string;
      argumentKeys: string[];
      outcome: McpToolCallOutcome;
      status?: string;
      mode?: DelegateTaskMode;
      taskId?: TaskId;
      childSessionId?: SessionId;
    }
  | { event: "list_changed"; clients: number }
  | { event: "disconnect"; connection: number; id?: SlotId; parentSessionId?: PlannerSessionId };

export interface OrchestratorMcpServerOptions {
  toolOptions: DelegateTaskToolOptions;
  onDelegateTask: (
    parentSessionId: PlannerSessionId,
    args: DelegateTaskArgs,
  ) => Promise<DelegateTaskResult> | DelegateTaskResult;
  onTaskStatus?: (
    parentSessionId: PlannerSessionId,
    args: TaskStatusArgs,
  ) => Promise<DelegateTaskResult> | DelegateTaskResult;
  onTaskCancel?: (
    parentSessionId: PlannerSessionId,
    args: TaskCancelArgs,
  ) => Promise<DelegateTaskResult> | DelegateTaskResult;
  onEvent?: (event: McpBridgeEvent) => void;
  onTokenIssued?: (token: string) => void;
}

interface ClientConnectionState {
  socket: net.Socket;
  connection: number;
  authenticated: boolean;
  slotId: SlotId | null;
  buffer: string;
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
  private readonly issuedSessions = new Set<SlotId>();
  private readonly onDelegateTask: OrchestratorMcpServerOptions["onDelegateTask"];
  private readonly onTaskStatus: OrchestratorMcpServerOptions["onTaskStatus"];
  private readonly onTaskCancel: OrchestratorMcpServerOptions["onTaskCancel"];
  private readonly onEvent: OrchestratorMcpServerOptions["onEvent"];
  private readonly onTokenIssued: OrchestratorMcpServerOptions["onTokenIssued"];
  private connectionSeq = 0;
  private readonly clients = new Set<ClientConnectionState>();
  private readonly sessionAliases = new Map<SlotId, PlannerSessionId>();
  private toolOptions: DelegateTaskToolOptions;
  private serializedTools: string;
  private server: net.Server | null = null;
  private startPromise: Promise<number> | null = null;
  private port: number | null = null;
  private closed = false;

  constructor(options: OrchestratorMcpServerOptions) {
    this.toolOptions = {
      ...options.toolOptions,
      availableModels: [...options.toolOptions.availableModels],
    };
    this.serializedTools = JSON.stringify(buildOrchestratorTools(this.toolOptions));
    this.onDelegateTask = options.onDelegateTask;
    this.onTaskStatus = options.onTaskStatus;
    this.onTaskCancel = options.onTaskCancel;
    this.onEvent = options.onEvent;
    this.onTokenIssued = options.onTokenIssued;
  }

  private deriveToken(slotId: SlotId): string {
    return crypto.createHmac("sha256", this.signingKey).update(slotId).digest("hex");
  }

  issueToken(slotId: SlotId): string {
    const token = this.deriveToken(slotId);
    this.issuedSessions.add(slotId);
    this.secrets.add(token);
    if (this.onTokenIssued) {
      try {
        this.onTokenIssued(token);
      } catch {}
    }
    return token;
  }

  private emit(event: McpBridgeEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {}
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
    const nextSerialized = JSON.stringify(buildOrchestratorTools(next));
    if (nextSerialized === this.serializedTools) {
      return false;
    }
    this.toolOptions = next;
    this.serializedTools = nextSerialized;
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

  bindSession(aliasId: SlotId, realSessionId: PlannerSessionId): void {
    this.sessionAliases.set(aliasId, realSessionId);
  }

  clearSessionBindings(): void {
    this.issuedSessions.clear();
    this.sessionAliases.clear();
    for (const client of this.clients) {
      client.socket.destroy();
    }
  }

  unbindSlot(slotId: SlotId): void {
    this.sessionAliases.delete(slotId);
    this.issuedSessions.delete(slotId);
    for (const client of this.clients) {
      if (client.authenticated && client.slotId === slotId) {
        client.socket.destroy();
      }
    }
  }

  unbindSession(id: SlotId | SessionId): void {
    const revoked = new Set<SlotId>();
    for (const issued of this.issuedSessions) {
      if (issued === id) revoked.add(issued);
    }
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
      if (client.authenticated && client.slotId !== null && revoked.has(client.slotId)) {
        client.socket.destroy();
      }
    }
  }

  buildMcpServerEntry(slotId: SlotId): McpServerStdio {
    const port = this.getPort();
    const token = this.issueToken(slotId);
    return {
      name: MCP_SERVER_NAME,
      command: process.execPath,
      args: resolveShimCommandArgs(),
      env: [
        { name: "SUPERGRAVITY_MCP_PORT", value: String(port) },
        { name: "SUPERGRAVITY_MCP_TOKEN", value: token },
        { name: "SUPERGRAVITY_PARENT_SESSION_ID", value: slotId },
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
      slotId: null,
      buffer: "",
    };
    this.clients.add(state);

    const cleanup = () => {
      this.clients.delete(state);
      const parentSessionId =
        state.authenticated && state.slotId !== null ? this.sessionAliases.get(state.slotId) : undefined;
      this.emit({
        event: "disconnect",
        connection: state.connection,
        ...(state.authenticated && state.slotId !== null ? { id: state.slotId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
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
          if (!this.authenticate(state, line) || state.slotId === null) {
            this.emit({ event: "connect", connection: state.connection, status: "rejected" });
            socket.destroy();
            return;
          }
          const parentSessionId = this.sessionAliases.get(state.slotId);
          this.emit({
            event: "connect",
            connection: state.connection,
            status: "ok",
            id: state.slotId,
            ...(parentSessionId ? { parentSessionId } : {}),
          });
          continue;
        }

        pending += 1;
        const finish = (): void => {
          pending -= 1;
          endWhenDrained();
        };
        void this.handleJsonRpcLine(state, line)
          .catch(() => {
            try {
              socket.destroy();
            } catch {}
          })
          .then(finish, finish);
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
    const slotId = parseSlotId(parsed.sessionId);
    if (!token || slotId === null || !this.issuedSessions.has(slotId)) {
      return false;
    }
    if (!timingSafeTokenMatch(this.deriveToken(slotId), token)) {
      return false;
    }
    state.authenticated = true;
    state.slotId = slotId;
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
    const slotId = state.slotId;
    if (slotId === null || !this.issuedSessions.has(slotId)) {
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
      const parentSessionId = this.sessionAliases.get(slotId);
      if (hasId) {
        this.sendResult(state.socket, id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        });
      }
      this.emit({
        event: "initialize",
        connection: state.connection,
        id: slotId,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...("protocolVersion" in params ? { protocolVersion: params.protocolVersion } : {}),
        ...(hasId ? { answeredProtocolVersion: MCP_PROTOCOL_VERSION } : {}),
        ...("clientInfo" in params ? { clientInfo: params.clientInfo } : {}),
        ...("capabilities" in params ? { capabilities: params.capabilities } : {}),
      });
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
      const tools = buildOrchestratorTools(this.toolOptions);
      this.sendResult(state.socket, id, { tools });
      const parentSessionId = this.sessionAliases.get(slotId);
      this.emit({
        event: "tools/list",
        connection: state.connection,
        id: slotId,
        ...(parentSessionId ? { parentSessionId } : {}),
        toolNames: tools.map((tool) => tool.name),
      });
      return;
    }

    if (message.method === "tools/call") {
      const params = isRecord(message.params) ? message.params : null;
      const toolName = params ? nonEmptyString(params.name) : undefined;
      const parentSessionId = this.sessionAliases.get(slotId);
      const callEvent = (
        outcome: McpToolCallOutcome,
        extra?: {
          status?: string;
          mode?: DelegateTaskMode;
          taskId?: TaskId;
          childSessionId?: SessionId;
        },
      ) =>
        this.emit({
          event: "tools/call",
          connection: state.connection,
          id: slotId,
          ...(parentSessionId ? { parentSessionId } : {}),
          tool: toolName ?? "",
          argumentKeys: isRecord(params?.arguments) ? Object.keys(params.arguments) : [],
          outcome,
          ...(extra?.status ? { status: extra.status } : {}),
          ...(extra?.mode ? { mode: extra.mode } : {}),
          ...(extra?.taskId ? { taskId: extra.taskId } : {}),
          ...(extra?.childSessionId ? { childSessionId: extra.childSessionId } : {}),
        });
      if (toolName !== "delegate_task" && toolName !== "task_status" && toolName !== "task_cancel") {
        callEvent("unknown-tool");
        if (hasId) {
          this.sendError(state.socket, id, -32602, `Unknown tool: ${toolName ?? ""}`);
        }
        return;
      }

      const validated =
        toolName === "delegate_task" ? parseDelegateTaskArgs(params?.arguments) : parseTaskIdArgs(params?.arguments);
      if (!validated.ok) {
        callEvent("invalid-arguments");
        if (hasId) {
          this.sendError(state.socket, id, -32602, `Invalid arguments: ${validated.error}`);
        }
        return;
      }

      const callMode: DelegateTaskMode | undefined =
        toolName === "delegate_task" ? ((validated.value as DelegateTaskArgs).mode ?? "blocking") : undefined;
      const argTaskId: TaskId | undefined =
        toolName === "delegate_task" ? undefined : (validated.value as TaskStatusArgs).task_id;

      if (!parentSessionId) {
        callEvent("handler-threw", {
          ...(callMode ? { mode: callMode } : {}),
          ...(argTaskId ? { taskId: argTaskId } : {}),
        });
        if (hasId) {
          this.sendError(state.socket, id, -32000, "Session is not bound");
        }
        return;
      }

      try {
        let result: DelegateTaskResult;
        if (toolName === "delegate_task") {
          result = await this.onDelegateTask(parentSessionId, validated.value as DelegateTaskArgs);
        } else if (toolName === "task_status") {
          result = this.onTaskStatus
            ? await this.onTaskStatus(parentSessionId, validated.value as TaskStatusArgs)
            : { status: "error", code: "task_not_found", error: "Task not found or no longer available" };
        } else {
          result = this.onTaskCancel
            ? await this.onTaskCancel(parentSessionId, validated.value as TaskCancelArgs)
            : { status: "error", code: "task_not_found", error: "Task not found or no longer available" };
        }
        const scrubbed = scrubBridgePayload(result, this.secrets);
        const resultStatus =
          isRecord(scrubbed) && typeof scrubbed.status === "string" && scrubbed.status.length > 0
            ? scrubbed.status
            : undefined;
        const resultTaskId = (isRecord(scrubbed) ? parseTaskId(scrubbed.task_id) : null) ?? argTaskId;
        const resultChildSessionId = (isRecord(scrubbed) ? parseSessionId(scrubbed.session_id) : null) ?? undefined;
        callEvent(delegateResultOutcome(result), {
          ...(resultStatus ? { status: resultStatus } : {}),
          ...(callMode ? { mode: callMode } : {}),
          ...(resultTaskId ? { taskId: resultTaskId } : {}),
          ...(resultChildSessionId ? { childSessionId: resultChildSessionId } : {}),
        });
        if (hasId) {
          this.sendResult(state.socket, id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            ...(result.status === "error" ? { isError: true } : {}),
          });
        }
      } catch (err) {
        callEvent("handler-threw", {
          ...(callMode ? { mode: callMode } : {}),
          ...(argTaskId ? { taskId: argTaskId } : {}),
        });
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
