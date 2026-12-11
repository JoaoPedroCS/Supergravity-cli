import { errorMessage, isRecord } from "../util/guards.js";

export const AUTH_MESSAGE =
  "Authentication required for 'agy acp'. Run 'agy acp --login' (or sign in via 'agy') and try again.";

export const AUTH_TEXT_RE =
  /\bauth(?:entication|orization)?\s*(?:required|failed|error)\b|\bunauthenticated\b|\bunauthorized\b|\bnot\s+(?:logged|signed)\s+in\b|\blogin\s+required\b|\bplease\s+(?:log|sign)\s+in\b|agy\s+acp\s+--login|\bsign\s*in\b/i;

const STARTUP_PREFIX = "Failed to start 'agy acp': ";

export function isAuthError(error: unknown, stderrText = ""): boolean {
  if (isRecord(error) && error.code === -32000) {
    return true;
  }
  return AUTH_TEXT_RE.test(`${errorMessage(error)}\n${stderrText}`);
}

export function formatStartupError(error: unknown, stderrText = ""): Error {
  const detail = errorMessage(error);
  const trimmedStderr = stderrText.trim();
  if (detail.startsWith(AUTH_MESSAGE)) {
    return error instanceof Error ? error : new Error(detail);
  }
  if (
    detail.startsWith(STARTUP_PREFIX) &&
    (trimmedStderr.length === 0 || detail.includes(trimmedStderr))
  ) {
    return error instanceof Error ? error : new Error(detail);
  }
  if (isAuthError(error, stderrText)) {
    return new Error(AUTH_TEXT_RE.test(detail) ? AUTH_MESSAGE : `${AUTH_MESSAGE} (${detail})`);
  }
  if (trimmedStderr.length > 0 && !detail.includes(trimmedStderr)) {
    return new Error(`${STARTUP_PREFIX}${detail} (${trimmedStderr})`);
  }
  return error instanceof Error ? error : new Error(detail);
}
