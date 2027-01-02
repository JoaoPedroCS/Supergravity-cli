import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { AcpClient, type AcpClientOptions } from "../../src/acp/client.js";
import { createDebugLogger, type DebugLogger } from "../../src/acp/debug-log.js";
import { SessionStore } from "../../src/store/session-store.js";
import type { AvailableCommand } from "../../src/types/acp.js";
import { checkAgyPayload } from "./agy-contract.js";

export interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];
  ignoreSigterm = false;
  private buffer = "";
  private readonly methodsById = new Map<number | string, string>();
  private readonly handlers = new Set<(msg: RpcMessage) => void>();

  constructor() {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) {
          const parsed = JSON.parse(line) as RpcMessage;
          if (parsed.id != null && parsed.method) this.methodsById.set(parsed.id, parsed.method);
          for (const handler of this.handlers) {
            handler(parsed);
          }
        }
        idx = this.buffer.indexOf("\n");
      }
    });
  }

  onClientMessage(handler: (msg: RpcMessage) => void): void {
    this.handlers.add(handler);
  }

  private sendToClient(msg: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  }

  respond(id: number | string, result: unknown): void {
    const method = this.methodsById.get(id);
    if (!method) throw new Error(`No request for response ${id}`);
    checkAgyPayload(method, result);
    this.sendToClient({ id, result });
  }

  respondMalformed(id: number | string, result: unknown): void {
    this.sendToClient({ id, result });
  }

  respondError(id: number | string, code: number, message: string, data?: unknown): void {
    this.sendToClient({ id, error: { code, message, data } });
  }

  notify(method: string, params: unknown): void {
    if (method === "session/update") checkAgyPayload(method, params);
    this.sendToClient({ method, params });
  }

  notifyMalformed(method: string, params: unknown): void {
    this.sendToClient({ method, params });
  }

  requestClient(id: number | string, method: string, params: unknown): void {
    this.sendToClient({ id, method, params });
  }

  crash(code = 1): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killCalls.push(signal);
    if (signal === "SIGTERM" && this.ignoreSigterm) {
      return true;
    }
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      setImmediate(() => this.emit("exit", null, this.signalCode));
    }
    return true;
  }
}

export interface FakeAgyHandlers {
  capabilities?: Record<string, unknown>;
  agentInfo?: { name: string; version: string };
  availableCommands?: AvailableCommand[];
  assertNoUnadvertisedSlash?: boolean;
  onSpawn?: (child: FakeChildProcess, index: number, cmd: string, args: readonly string[], opts: unknown) => void;
  onMessage?: (msg: RpcMessage, child: FakeChildProcess, index: number) => boolean | void;
  onInitialize?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionNew?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionLoad?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionList?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionPrompt?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionFork?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionResume?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionClose?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSessionCancel?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSetModel?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onSetConfigOption?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
  onLogout?: (msg: RpcMessage, child: FakeChildProcess, index: number) => void;
}

export function defaultSessionNewPayload(sessionId: string): Record<string, unknown> {
  return {
    sessionId,
    modes: {
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
      ],
    },
    models: {
      currentModelId: "gemini-4-neon",
      availableModels: [
        { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
        { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
        { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        name: "Model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        name: "Thought Level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "XHigh" },
        ],
      },
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        type: "select",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "plan", name: "Plan" },
        ],
      },
    ],
  };
}

export class FakeAgyServer {
  readonly children: FakeChildProcess[] = [];
  readonly spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: unknown }> = [];
  readonly requests: Array<{ method: string; params: Record<string, unknown>; id?: number | string | null }> = [];
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  readonly prompts: Array<{ sessionId: string; prompt: Array<Record<string, unknown>> }> = [];
  readonly clientResponses: RpcMessage[] = [];
  readonly invariantErrors: string[] = [];

  private sessionSeq = 0;
  private readonly handlers: FakeAgyHandlers;
  private readonly advertisedBySession = new Map<string, Set<string>>();
  private readonly capabilitiesByChild = new Map<number, Record<string, unknown>>();

  constructor(handlers: FakeAgyHandlers = {}) {
    this.handlers = handlers;
  }

  setSessionCommands(sessionId: string, commands: readonly AvailableCommand[]): void {
    this.advertisedBySession.set(sessionId, new Set(commands.map((c) => c.name.toLowerCase())));
    const child = this.children.at(-1);
    child?.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [...commands],
      },
    });
  }

  private getAllowedCommands(sessionId: string): Set<string> {
    const perSession = this.advertisedBySession.get(sessionId);
    if (perSession) {
      return perSession;
    }
    return new Set((this.handlers.availableCommands ?? []).map((c) => c.name.toLowerCase()));
  }

  private checkWireInvariants(msg: RpcMessage, childIndex: number): string | null {
    if (msg.method === "initialize") {
      const caps = msg.params?.clientCapabilities;
      if (
        typeof caps !== "object" ||
        caps === null ||
        Array.isArray(caps) ||
        Object.keys(caps).length > 0 ||
        "fs" in caps ||
        "terminal" in caps
      ) {
        return `Expected empty clientCapabilities {}, got ${JSON.stringify(caps)}`;
      }
    }

    const meta = (msg.params as { _meta?: { antigravity?: Record<string, unknown> } } | undefined)?._meta?.antigravity;
    if (meta && typeof meta === "object") {
      for (const key of ["systemPrompt", "autoReview"]) {
        if (key in meta) {
          return `Client sent excluded _meta.antigravity.${key} in ${msg.method ?? "response"}`;
        }
      }
    }

    if (msg.method === "session/prompt" && msg.params) {
      const sessionId = String(msg.params.sessionId ?? "");
      const blocks = Array.isArray(msg.params.prompt) ? (msg.params.prompt as Array<Record<string, unknown>>) : [];
      this.prompts.push({ sessionId, prompt: blocks });

      const hasImage = blocks.some((b) => b.type === "image");
      const activeCaps = this.capabilitiesByChild.get(childIndex) ?? this.handlers.capabilities;
      const imageSupported = Boolean(
        (activeCaps as { promptCapabilities?: { image?: boolean } } | undefined)?.promptCapabilities?.image,
      );
      if (hasImage && !imageSupported) {
        return "Image prompt sent without promptCapabilities.image";
      }

      if (this.handlers.assertNoUnadvertisedSlash !== false) {
        const first = blocks[0];
        if (first?.type === "text" && typeof first.text === "string") {
          const trimmed = first.text.trimStart();
          if (trimmed.startsWith("/")) {
            const cmd = trimmed.slice(1).split(/\s/)[0]?.toLowerCase() ?? "";
            const allowed = this.getAllowedCommands(sessionId);
            if (!cmd.includes("/") && (!cmd || !allowed.has(cmd))) {
              return `Unadvertised slash command reached session/prompt: ${trimmed}`;
            }
          }
        }
      }
    }
    return null;
  }

  readonly spawnFn: typeof spawn = ((cmd: string, args: readonly string[], opts?: unknown): ChildProcess => {
    const index = this.children.length;
    const child = new FakeChildProcess();
    this.children.push(child);
    this.spawnCalls.push({ cmd, args, opts });

    let initRequestId: number | string | null = null;
    const origRespond = child.respond.bind(child);
    child.respond = (id, result) => {
      if (id === initRequestId && typeof result === "object" && result !== null) {
        const caps = (result as { agentCapabilities?: Record<string, unknown> }).agentCapabilities;
        if (caps) {
          this.capabilitiesByChild.set(index, caps);
        }
      }
      origRespond(id, result);
    };

    child.onClientMessage((msg) => {
      if (msg.method === "initialize" && msg.id != null) {
        initRequestId = msg.id;
      }
      if (msg.method) {
        if (msg.id != null) {
          this.requests.push({ method: msg.method, params: msg.params ?? {}, id: msg.id });
        } else {
          this.notifications.push({ method: msg.method, params: msg.params ?? {} });
        }
      } else if (msg.id != null) {
        this.clientResponses.push(msg);
      }

      const violation = this.checkWireInvariants(msg, index);
      if (violation) {
        this.invariantErrors.push(violation);
        if (msg.id != null) {
          child.respondError(msg.id, -32602, violation);
          return;
        }
      }

      if (this.handlers.onMessage?.(msg, child, index)) {
        return;
      }

      const h = this.handlers;
      if (msg.method === "initialize" && msg.id != null) {
        if (h.onInitialize) return h.onInitialize(msg, child, index);
        child.respond(msg.id, {
          protocolVersion: 1,
          agentInfo: h.agentInfo ?? { name: "agy", version: "1.5.25" },
          agentCapabilities: h.capabilities ?? {
            loadSession: true,
            promptCapabilities: { image: true },
            sessionCapabilities: { fork: {}, resume: {}, additionalDirectories: {} },
            auth: { logout: {} },
          },
        });
      } else if (msg.method === "session/new" && msg.id != null) {
        if (h.onSessionNew) return h.onSessionNew(msg, child, index);
        this.sessionSeq += 1;
        const sessionId = `s-${this.sessionSeq}`;
        child.respond(msg.id, defaultSessionNewPayload(sessionId));
        if (h.availableCommands) {
          this.advertisedBySession.set(sessionId, new Set(h.availableCommands.map((c) => c.name.toLowerCase())));
          child.notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: h.availableCommands,
            },
          });
        }
      } else if (msg.method === "session/load" && msg.id != null) {
        if (h.onSessionLoad) return h.onSessionLoad(msg, child, index);
        child.respond(msg.id, {});
      } else if (msg.method === "session/list" && msg.id != null) {
        if (h.onSessionList) return h.onSessionList(msg, child, index);
        child.respond(msg.id, { sessions: [] });
      } else if (msg.method === "session/prompt" && msg.id != null) {
        if (h.onSessionPrompt) return h.onSessionPrompt(msg, child, index);
        child.respond(msg.id, { stopReason: "end_turn" });
      } else if (msg.method === "session/fork" && msg.id != null) {
        if (h.onSessionFork) return h.onSessionFork(msg, child, index);
        this.sessionSeq += 1;
        child.respond(msg.id, { sessionId: `s-${this.sessionSeq}` });
      } else if (msg.method === "session/resume" && msg.id != null) {
        if (h.onSessionResume) return h.onSessionResume(msg, child, index);
        child.respond(msg.id, {});
      } else if (msg.method === "session/close" && msg.id != null) {
        if (h.onSessionClose) return h.onSessionClose(msg, child, index);
        child.respond(msg.id, {});
      } else if (msg.method === "session/cancel") {
        h.onSessionCancel?.(msg, child, index);
      } else if (msg.method === "session/set_model" && msg.id != null) {
        if (h.onSetModel) return h.onSetModel(msg, child, index);
        child.respond(msg.id, {});
      } else if (msg.method === "session/set_config_option" && msg.id != null) {
        if (h.onSetConfigOption) return h.onSetConfigOption(msg, child, index);
        const configId = msg.params?.configId;
        const value = msg.params?.value;
        if (configId === "thought_level" && typeof value === "string") {
          child.respond(msg.id, {
            configOptions: [
              {
                id: "thought_level",
                category: "thought_level",
                name: "Thought Level",
                type: "select",
                currentValue: value,
                options: [
                  { value: "low", name: "Low" },
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                  { value: "xhigh", name: "XHigh" },
                ],
              },
            ],
          });
        } else if (configId === "mode" && typeof value === "string") {
          child.respond(msg.id, {
            configOptions: [
              {
                id: "mode",
                category: "mode",
                name: "Mode",
                type: "select",
                currentValue: value,
                options: [
                  { value: "default", name: "Default" },
                  { value: "plan", name: "Plan" },
                ],
              },
            ],
          });
        } else {
          child.respond(msg.id, {});
        }
      } else if (msg.method === "logout" && msg.id != null) {
        if (h.onLogout) return h.onLogout(msg, child, index);
        child.respond(msg.id, {});
      }
    });

    this.handlers.onSpawn?.(child, index, cmd, args, opts);
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
}

export function createConnectedClient(
  handlers: FakeAgyHandlers = {},
  options: Omit<Partial<AcpClientOptions>, "spawnFn" | "store" | "debugLogger"> & {
    store?: SessionStore;
    debugLogger?: DebugLogger;
  } = {},
) {
  const server = new FakeAgyServer(handlers);
  const store =
    options.store ??
    new SessionStore({
      badgeThrottleMs: 0,
      ...(options.now ? { now: options.now } : {}),
    });
  const debugLogger = options.debugLogger ?? createDebugLogger({ enabled: false });
  const client = new AcpClient({
    store,
    debugLogger,
    spawnFn: server.spawnFn,
    killGraceMs: options.killGraceMs ?? 30,
    ...(options.isolated !== undefined ? { isolated: options.isolated } : {}),
    ...(options.autoCompactOverride !== undefined ? { autoCompactOverride: options.autoCompactOverride } : {}),
    ...(options.orchestratorConfig !== undefined ? { orchestratorConfig: options.orchestratorConfig } : {}),
    ...(options.orchestratorTaskLimits !== undefined ? { orchestratorTaskLimits: options.orchestratorTaskLimits } : {}),
    ...(options.onBridgeEvent !== undefined ? { onBridgeEvent: options.onBridgeEvent } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.checkpointService !== undefined ? { checkpointService: options.checkpointService } : {}),
    ...(options.onInvariantViolation !== undefined ? { onInvariantViolation: options.onInvariantViolation } : {}),
  });
  return { server, store, client };
}
