import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface McpShimIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  exit: (code: number) => void;
}

export function runMcpShim(
  env: NodeJS.ProcessEnv = process.env,
  io: McpShimIo = { stdin: process.stdin, stdout: process.stdout, exit: (code) => process.exit(code) },
): net.Socket | null {
  const port = Number(env.SUPERGRAVITY_MCP_PORT);
  const token = env.SUPERGRAVITY_MCP_TOKEN ?? "";
  const sessionId = env.SUPERGRAVITY_PARENT_SESSION_ID ?? "";

  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !sessionId) {
    io.exit(1);
    return null;
  }

  let exited = false;
  let hadError = false;
  let connected = false;
  let outputPending = 0;
  let socketClosed = false;
  const finish = (code: number) => {
    if (exited) return;
    exited = true;
    io.exit(code);
  };

  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.setNoDelay(true);
  socket.on("connect", () => {
    connected = true;
  });

  socket.write(`${JSON.stringify({ type: "auth", token, sessionId })}\n`);

  io.stdin.on("data", (chunk: Buffer | string) => {
    if (!socket.destroyed && !socket.write(chunk)) {
      io.stdin.pause();
    }
  });
  socket.on("drain", () => io.stdin.resume());
  const endInput = () => {
    if (!socket.destroyed && !socket.writableEnded) socket.end();
  };
  io.stdin.on("end", endInput);
  io.stdin.on("close", endInput);
  io.stdin.on("error", () => {
    hadError = true;
    socket.destroy();
  });

  const finishWhenDrained = () => {
    if (socketClosed && outputPending === 0) finish(hadError ? 1 : 0);
  };
  socket.on("data", (chunk: Buffer | string) => {
    outputPending += 1;
    if (!io.stdout.write(chunk, (error?: Error | null) => {
      outputPending -= 1;
      if (!error) finishWhenDrained();
    })) {
      socket.pause();
    }
  });
  io.stdout.on("drain", () => socket.resume());
  io.stdout.on("error", () => {
    socket.destroy();
    finish(0);
  });
  socket.on("error", () => {
    if (!connected) hadError = true;
  });
  socket.on("close", () => {
    io.stdin.pause();
    socketClosed = true;
    finishWhenDrained();
  });

  return socket;
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runMcpShim();
}
