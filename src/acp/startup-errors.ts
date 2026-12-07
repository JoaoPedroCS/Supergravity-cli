import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { errorMessage, isRecord } from "../util/guards.js";

export const AUTH_MESSAGE =
  "Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again.";

const AUTH_TEXT_RE =
  /auth(?:entication)?\s*(?:required|failed|error)|unauthenticated|unauthorized|not\s+logged\s+in|login\s+required|agy\s+acp\s+--login|sign\s*in/i;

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
