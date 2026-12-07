import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { errorMessage, isRecord } from "../util/guards.js";

export const AUTH_MESSAGE =
  "Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again.";

const AUTH_TEXT_RE =
  /\bauth(?:entication)?\s*(?:required|failed|error)\b|\bunauthenticated\b|\bunauthorized\b|\bnot\s+logged\s+in\b|\blogin\s+required\b|agy\s+acp\s+--login|\bsign\s*in\b/i;

export function isAuthError(error: unknown, stderrText = ""): boolean {
  if (error instanceof RequestError && error.code === -32000) {
    return true;
  }
  if (isRecord(error) && error.code === -32000) {
    return true;
  }
  return AUTH_TEXT_RE.test(`${errorMessage(error)}\n${stderrText}`);
}

export function formatStartupError(error: unknown, stderrText = ""): Error {
  const detail = errorMessage(error);
  if (isAuthError(error, stderrText)) {
    return new Error(`${AUTH_MESSAGE} (${detail})`);
  }
  const trimmedStderr = stderrText.trim();
  if (trimmedStderr.length > 0 && !detail.includes(trimmedStderr)) {
    return new Error(`Failed to start 'agy acp': ${detail} (${trimmedStderr})`);
  }
  return error instanceof Error ? error : new Error(detail);
}
