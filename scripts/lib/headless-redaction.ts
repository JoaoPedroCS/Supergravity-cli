import { isRecord } from "../../src/util/guards.js";
import { stripTerminalControls } from "../../src/util/terminal-text.js";
import { takeUtf8Bytes } from "./session-driver-types.js";

export const REDACTED = "[redacted]";
export const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;

const MIN_SECRET_LENGTH = 16;

const SENSITIVE_KEY_RE =
  /^(?:password|passwd|passphrase|secret|token|api[-_]?key|access[-_]?key|auth(?:orization)?|cookie|set[-_]?cookie|credential|private[-_]?key|client[-_]?secret|access[-_]?token|session[-_]?token|refresh[-_]?token|id[-_]?token|bearer|mcp[-_]?token|supergravity[-_]?mcp[-_]?token)$/i;

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const IMAGE_DATA_URI_RE = /(data:image\/[a-zA-Z0-9.+-]+;base64,)[A-Za-z0-9+/=\s]+/g;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KNOWN_TOKEN_PREFIX_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const KEY_VALUE_SECRET_RE =
  /\b(SUPERGRAVITY_MCP_TOKEN|password|passwd|secret|(?:access[_-]?|refresh[_-]?|session[_-]?)?token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie)(?:["'])?\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const CLI_FLAG_SECRET_RE =
  /(--(?:token|api-key|password|secret|auth|authorization|bearer))(=|\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/gi;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

export interface HeadlessRedactor {
  addSecret(secret: string): void;
  redactText(text: string): string;
  redactValue<T>(value: T): T;
}

export function createHeadlessRedactor(initialSecrets: readonly string[] = []): HeadlessRedactor {
  const secrets = new Set<string>();

  const addSecret = (secret: string): void => {
    if (secret.length >= MIN_SECRET_LENGTH) {
      secrets.add(secret);
    }
  };

  for (const secret of initialSecrets) {
    addSecret(secret);
  }

  const scrubRegisteredSecrets = (text: string): string => {
    if (secrets.size === 0) return text;
    let out = text;
    for (const secret of secrets) {
      const prefix = secret.slice(0, MIN_SECRET_LENGTH);
      const start = out.lastIndexOf(prefix);
      if (start >= 0 && secret.startsWith(out.slice(start))) out = out.slice(0, start) + REDACTED;
      if (out.includes(secret)) {
        out = out.replaceAll(secret, REDACTED);
      }
      if (/[\u0000-\u001f\u007f-\u009f]/.test(out)) {
        const plain = stripTerminalControls(out, { keepLayout: true });
        if (plain.includes(secret)) {
          out = plain.replaceAll(secret, REDACTED);
        }
      }
    }
    return out;
  };

  const redactText = (text: string): string => {
    if (text.length === 0) return text;
    let out = scrubRegisteredSecrets(text);
    out = out.replace(PEM_PRIVATE_KEY_RE, "[redacted-private-key]");
    out = out.replace(IMAGE_DATA_URI_RE, "$1[base64 omitted]");
    out = out.replace(BEARER_RE, `$1${REDACTED}`);
    out = out.replace(KNOWN_TOKEN_PREFIX_RE, REDACTED);
    out = out.replace(KEY_VALUE_SECRET_RE, `$1$2${REDACTED}`);
    out = out.replace(CLI_FLAG_SECRET_RE, `$1$2${REDACTED}`);
    return out;
  };

  const redactValue = <T>(value: T): T => {
    const seen = new WeakSet<object>();

    const visit = (node: unknown): unknown => {
      if (typeof node === "string") return redactText(node);
      if (node === null || typeof node !== "object") return node;
      if (seen.has(node)) return "[circular]";
      seen.add(node);

      if (Array.isArray(node)) {
        return node.map((item, index) => {
          const previous = node[index - 1];
          return typeof previous === "string" && previous.startsWith("--") && isSensitiveKey(previous.slice(2))
            ? REDACTED
            : visit(item);
        });
      }

      if (!isRecord(node)) return node;

      const isImageBlock =
        (node.type === "image" || (typeof node.mimeType === "string" && node.mimeType.startsWith("image/"))) &&
        typeof node.data === "string";
      const isSensitiveEnvPair =
        typeof node.name === "string" && isSensitiveKey(node.name) && typeof node.value === "string";

      const result: Record<string, unknown> = {};
      for (const key of Object.keys(node)) {
        const cleanKey = redactText(key);
        const rawVal = node[key];
        if (isImageBlock && key === "data" && typeof rawVal === "string") {
          result[cleanKey] = `[${rawVal.length} chars base64 omitted]`;
          continue;
        }
        if (isSensitiveEnvPair && key === "value") {
          result[cleanKey] = REDACTED;
          continue;
        }
        if (isSensitiveKey(key) && rawVal !== undefined && rawVal !== null) {
          result[cleanKey] = REDACTED;
          continue;
        }
        result[cleanKey] = visit(rawVal);
      }
      return result;
    };

    return visit(value) as T;
  };

  return { addSecret, redactText, redactValue };
}

export interface WritableTextStream {
  write(chunk: string | Uint8Array): boolean;
  destroyed?: boolean;
  writableEnded?: boolean;
}

export interface BoundedStderrWriter {
  readonly bytesWritten: number;
  readonly truncated: boolean;
  write(text: string): void;
  writeLine(text: string): void;
}

/**
 * Write redacted, UTF-8-safe diagnostics to stderr without ever exceeding `maxBytes`.
 */
export function createBoundedStderrWriter(
  stream: WritableTextStream,
  redactor: HeadlessRedactor,
  maxBytes: number = DEFAULT_MAX_STDERR_BYTES,
): BoundedStderrWriter {
  const cap = Math.max(0, Math.floor(maxBytes));
  let bytesWritten = 0;
  let truncated = false;

  const write = (text: string): void => {
    if (text.length === 0 || stream.destroyed || stream.writableEnded) return;
    const redacted = redactor.redactText(text);
    const remaining = cap - bytesWritten;
    if (remaining <= 0) {
      truncated = true;
      return;
    }
    const taken = takeUtf8Bytes(redacted, remaining);
    if (taken.truncated) truncated = true;
    if (taken.bytes === 0) return;
    bytesWritten += taken.bytes;
    try {
      stream.write(taken.slice);
    } catch {
      // Best-effort diagnostics write; never crash on broken stderr.
    }
  };

  const writeLine = (text: string): void => {
    write(text.endsWith("\n") ? text : `${text}\n`);
  };

  return {
    get bytesWritten() {
      return bytesWritten;
    },
    get truncated() {
      return truncated;
    },
    write,
    writeLine,
  };
}
