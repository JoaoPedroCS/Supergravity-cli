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
    if (!socket.destroyed) {
      socket.write(chunk);
    }
  });
  io.stdin.on("end", () => {
    socket.destroy();
    finish(0);
  });
  io.stdin.on("close", () => {
    socket.destroy();
    finish(0);
  });

  socket.on("data", (chunk: Buffer | string) => {
    io.stdout.write(chunk);
  });
  io.stdout.on("error", () => {
    socket.destroy();
    finish(0);
  });
  socket.on("error", () => {
    hadError = true;
  });
  socket.on("close", () => {
    finish(hadError && !connected ? 1 : 0);
  });

  return socket;
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runMcpShim();
}
