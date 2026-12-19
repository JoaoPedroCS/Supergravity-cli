import { errorMessage, isRecord, nonEmptyString } from "../../src/util/guards.js";
import {
  createBoundedStderrWriter,
  createHeadlessRedactor,
  type BoundedStderrWriter,
  type WritableTextStream,
} from "./headless-redaction.js";
import { createPilotDriver, type PilotDriver } from "./pilot-driver.js";
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  extractJsonRpcId,
  mapPilotErrorToRpc,
  type JsonRpcId,
  type PilotDriverOptions,
  type PilotMethodName,
} from "./pilot-protocol.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_SERVER_NAME = "supergravity-pilot";
const MCP_SERVER_VERSION = "0.1.0";
export { DEFAULT_MAX_MESSAGE_BYTES };

export interface PilotMcpToolDefinition {
  name: PilotMethodName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const REGION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["top", "left", "height", "width"],
  properties: {
    top: { type: "integer", minimum: 0 },
    left: { type: "integer", minimum: 0 },
    height: { type: "integer", minimum: 1 },
    width: { type: "integer", minimum: 1 },
  },
};

const MARK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outputBytes", "syncFrames"],
  properties: {
    outputBytes: { type: "integer", minimum: 0 },
    syncFrames: { type: "integer", minimum: 0 },
  },
};

export const PILOT_MCP_TOOLS: readonly PilotMcpToolDefinition[] = [
  {
    name: "launch",
    description: "Launch Supergravity CLI inside an isolated persistent POSIX PTY with fake agy and private state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        target: { type: "string", enum: ["source", "dist"] },
        cwd: { type: "string" },
        cols: { type: "integer", minimum: 20, maximum: 400 },
        rows: { type: "integer", minimum: 6, maximum: 200 },
        jobControl: { type: "boolean" },
        debug: { type: "boolean" },
        noMouse: { type: "boolean" },
        isolated: { type: "boolean" },
        term: { type: "string" },
        fakeAgyEnv: { type: "object", additionalProperties: { type: "string" } },
        skipSetupConfig: { type: "boolean" },
        withSetup: { type: "boolean" },
        idleTimeoutMs: { type: "integer", minimum: 50, maximum: 3_600_000 },
        startupTimeoutMs: { type: "integer", minimum: 100, maximum: 60_000 },
      },
    },
  },
  {
    name: "send_keys",
    description: "Send text, named key tokens, or hex bytes to an owned PTY session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        text: { type: "string" },
        hex: { type: "string" },
        keys: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "resize",
    description: "Resize both the PTY and headless terminal emulator for an owned session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId", "cols", "rows"],
      properties: {
        sessionId: { type: "string" },
        cols: { type: "integer", minimum: 20, maximum: 400 },
        rows: { type: "integer", minimum: 6, maximum: 200 },
      },
    },
  },
  {
    name: "wait_for_text",
    description: "Wait until matching text or regex renders after the latest input mark with parser drained.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        text: { type: "string" },
        regex: { type: "string" },
        timeoutMs: { type: "integer", minimum: 10, maximum: 60_000 },
        afterMark: MARK_SCHEMA,
        allowStale: { type: "boolean" },
        region: REGION_SCHEMA,
      },
    },
  },
  {
    name: "wait_for_idle",
    description: "Wait for a post-input condition to render and the terminal frame to settle.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        text: { type: "string" },
        regex: { type: "string" },
        timeoutMs: { type: "integer", minimum: 10, maximum: 60_000 },
        quietMs: { type: "integer", minimum: 10, maximum: 60_000 },
        stableMs: { type: "integer", minimum: 10, maximum: 60_000 },
        afterMark: MARK_SCHEMA,
        allowStale: { type: "boolean" },
        allowNoCondition: { type: "boolean" },
        region: REGION_SCHEMA,
      },
    },
  },
  {
    name: "snapshot",
    description: "Drain the terminal parser and return a redacted screen snapshot and live terminal attributes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        region: REGION_SCHEMA,
      },
    },
  },
  {
    name: "read_debug_log",
    description: "Read bounded redacted debug log output from the owned session's private state directory.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        maxBytes: { type: "integer", minimum: 1, maximum: 262_144 },
      },
    },
  },
  {
    name: "signal",
    description: "Send an allowlisted POSIX signal to the owned PTY session.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId", "signal"],
      properties: {
        sessionId: { type: "string" },
        signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGHUP", "SIGCONT", "SIGKILL", "SIGUSR2"] },
      },
    },
  },
  {
    name: "assert_clean_exit",
    description: "Verify exit status, terminal restoration, and owned fake-agy termination, then remove temp state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        expectedCode: { type: "integer", minimum: 0, maximum: 255 },
        expectedSignal: { type: ["string", "null"] },
        expectMouse: { type: "boolean" },
        expectAltScreen: { type: "boolean" },
        timeoutMs: { type: "integer", minimum: 10, maximum: 60_000 },
        checkAttrs: { type: "boolean" },
      },
    },
  },
  {
    name: "close_session",
    description: "Force-close one owned session, reap its processes, and delete temporary state.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
      },
    },
  },
];

const PILOT_TOOL_NAMES = new Set<string>(PILOT_MCP_TOOLS.map((tool) => tool.name));

export interface ReadableChunkStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  pause?(): unknown;
  unref?(): unknown;
}

export interface WritableOutputStream extends WritableTextStream {
  on?(event: "error" | "close", listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface PilotMcpServerOptions {
  driver?: PilotDriver;
  driverOptions?: PilotDriverOptions;
  input?: ReadableChunkStream;
  output?: WritableOutputStream;
  stderr?: WritableTextStream;
  maxMessageBytes?: number;
  signals?: readonly NodeJS.Signals[] | false;
}

export interface PilotMcpServer {
  readonly driver: PilotDriver;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

export function startPilotMcpServer(options: PilotMcpServerOptions = {}): PilotMcpServer {
  const driver = options.driver ?? createPilotDriver(options.driverOptions);
  const input: ReadableChunkStream = options.input ?? process.stdin;
  const output: WritableOutputStream = options.output ?? process.stdout;
  const maxMessageBytes = Math.max(1024, Math.floor(options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES));
  const redactor = createHeadlessRedactor(options.driverOptions?.secrets);
  const diag: BoundedStderrWriter | null = options.stderr
    ? createBoundedStderrWriter(options.stderr, redactor)
    : options.input === undefined
      ? createBoundedStderrWriter(process.stderr, redactor)
      : null;

  let closing = false;
  let closePromise: Promise<void> | null = null;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const sendJson = (payload: Record<string, unknown>): void => {
    if (closing || output.destroyed || output.writableEnded) return;
    try {
      output.write(`${JSON.stringify(payload)}\n`);
    } catch (error) {
      diag?.writeLine(`pilot-mcp write error: ${errorMessage(error)}`);
    }
  };

  const sendResult = (id: JsonRpcId, result: unknown): void => {
    sendJson({ jsonrpc: "2.0", id, result });
  };

  const sendError = (id: JsonRpcId, code: number, message: string, data?: Record<string, unknown>): void => {
    sendJson({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message: redactor.redactText(message),
        ...(data !== undefined ? { data: redactor.redactValue(data) } : {}),
      },
    });
  };

  const handleLine = async (line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      sendError(null, -32700, "Parse error");
      return;
    }

    if (!isRecord(parsed)) {
      sendError(null, -32600, "Invalid Request");
      return;
    }

    const hasId = "id" in parsed && parsed.id !== undefined;
    const id = extractJsonRpcId(parsed.id) ?? null;

    if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string" || parsed.method.length === 0) {
      sendError(id, -32600, "Invalid Request");
      return;
    }

    const method = parsed.method;
    if (method === "notifications/initialized") {
      return;
    }

    if (method === "initialize") {
      if (hasId) {
        sendResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        });
      }
      return;
    }

    if (method === "ping") {
      if (hasId) {
        sendResult(id, {});
      }
      return;
    }

    if (method === "tools/list") {
      if (!hasId) return;
      if (
        parsed.params !== undefined &&
        (!isRecord(parsed.params) ||
          (parsed.params.cursor !== undefined && typeof parsed.params.cursor !== "string") ||
          (parsed.params._meta !== undefined && !isRecord(parsed.params._meta)))
      ) {
        sendError(id, -32602, "Invalid tools/list parameters");
        return;
      }
      sendResult(id, { tools: PILOT_MCP_TOOLS });
      return;
    }

    if (method === "tools/call") {
      if (!isRecord(parsed.params)) {
        if (hasId) sendError(id, -32602, "tools/call params must be an object");
        return;
      }
      const toolName = nonEmptyString(parsed.params.name);
      if (!toolName || !PILOT_TOOL_NAMES.has(toolName)) {
        if (hasId) sendError(id, -32602, `Unknown tool: ${toolName ?? ""}`, { code: "UNKNOWN_TOOL" });
        return;
      }
      const args = parsed.params.arguments;
      if (args !== undefined && !isRecord(args)) {
        if (hasId) sendError(id, -32602, "tools/call arguments must be an object", { code: "INVALID_PARAMS" });
        return;
      }
      try {
        const result = await driver.dispatch(toolName, args ?? {});
        if (hasId) {
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
          });
        }
      } catch (error) {
        if (hasId) {
          const mapped = mapPilotErrorToRpc(error);
          sendError(id, mapped.code, mapped.message, mapped.data);
        }
      }
      return;
    }

    if (hasId) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  };

  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let discardingOversized = false;

  const processCompleteLine = (buf: Buffer): void => {
    if (closing) return;
    const line = buf.toString("utf8").trim();
    if (line.length === 0) return;
    void handleLine(line).catch((error) => {
      diag?.writeLine(`pilot-mcp handler error: ${errorMessage(error)}`);
    });
  };

  const onData = (chunk: Buffer | string): void => {
    if (closing) return;
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    while (buf.byteLength > 0) {
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (discardingOversized) {
          return;
        }
        if (lineBytes + buf.byteLength > maxMessageBytes) {
          lineChunks = [];
          lineBytes = 0;
          discardingOversized = true;
          return;
        }
        lineChunks.push(buf);
        lineBytes += buf.byteLength;
        return;
      }

      const segment = buf.subarray(0, nl);
      buf = buf.subarray(nl + 1);

      if (discardingOversized) {
        discardingOversized = false;
        sendError(null, -32600, `Request exceeds maximum size of ${maxMessageBytes} bytes`, {
          code: "FRAME_TOO_LARGE",
        });
        continue;
      }

      if (lineBytes + segment.byteLength > maxMessageBytes) {
        lineChunks = [];
        lineBytes = 0;
        sendError(null, -32600, `Request exceeds maximum size of ${maxMessageBytes} bytes`, {
          code: "FRAME_TOO_LARGE",
        });
        continue;
      }

      const complete = lineChunks.length === 0 ? segment : Buffer.concat([...lineChunks, segment]);
      lineChunks = [];
      lineBytes = 0;
      processCompleteLine(complete);
    }
  };

  const detach = (
    target: { off?: (...args: never[]) => unknown; removeListener?: (...args: never[]) => unknown },
    event: string,
    fn: (...args: never[]) => void,
  ): void => {
    if (typeof target.removeListener === "function") {
      (target.removeListener as (ev: string, listener: (...args: never[]) => void) => void)(event, fn);
    } else if (typeof target.off === "function") {
      (target.off as (ev: string, listener: (...args: never[]) => void) => void)(event, fn);
    }
  };

  const signalHandlers: Array<{ sig: NodeJS.Signals; handler: () => void }> = [];

  const onInputEnd = (): void => {
    void close();
  };
  const onInputError = (error: Error): void => {
    diag?.writeLine(`pilot-mcp stdin error: ${errorMessage(error)}`);
    void close();
  };
  const onOutputClose = (): void => {
    void close();
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    lineChunks = [];
    lineBytes = 0;

    detach(input, "data", onData as (...args: never[]) => void);
    detach(input, "end", onInputEnd as (...args: never[]) => void);
    detach(input, "close", onInputEnd as (...args: never[]) => void);
    detach(input, "error", onInputError as (...args: never[]) => void);
    input.pause?.();
    input.unref?.();
    detach(output, "error", onOutputClose as (...args: never[]) => void);
    detach(output, "close", onOutputClose as (...args: never[]) => void);
    for (const { sig, handler } of signalHandlers) {
      process.removeListener(sig, handler);
    }
    signalHandlers.length = 0;

    closePromise = driver.disposeAll().finally(() => {
      resolveClosed();
    });
    return closePromise;
  };

  input.on("data", onData);
  input.on("end", onInputEnd);
  input.on("close", onInputEnd);
  input.on("error", onInputError);
  output.on?.("error", onOutputClose);
  output.on?.("close", onOutputClose);

  const signals = options.signals === false ? [] : (options.signals ?? []);
  for (const sig of signals) {
    const handler = () => {
      void close();
    };
    process.on(sig, handler);
    signalHandlers.push({ sig, handler });
  }

  return {
    driver,
    closed,
    close,
  };
}
