import type { SessionState, TranscriptEntry } from "../types/acp.js";
import { isCutShort } from "./session-transitions.js";
import { toolCallOutcome } from "./tool-call-model.js";

export interface SessionDiagnostics {
  onInvariantViolation?: ((message: string) => void) | null;
}

export const defaultSessionDiagnostics: SessionDiagnostics = {};

export type CheckScope = "snapshot" | "update" | "replay" | "interruption";

function hasUnsettledTool(entry: TranscriptEntry): boolean {
  return (
    !entry.local &&
    entry.toolCalls.some((call) => {
      const outcome = toolCallOutcome(call);
      return !call.local && (outcome === "running" || outcome === "pending");
    })
  );
}

export function sessionViolation(session: SessionState, scope: CheckScope): string | undefined {
  if (session.pendingPermission && session.pendingPermission.sessionId !== session.sessionId) {
    return "Permission belongs to another session";
  }
  if (scope === "update") return;
  if (scope === "replay") {
    if (session.activeTurn || session.entries.some(hasUnsettledTool)) return "Replay left a turn or tool running";
    return;
  }
  const interrupted =
    scope === "interruption" || session.status === "interrupted" || isCutShort(session.lastStopReason ?? "");
  if (!interrupted) return;
  if (session.activeTurn) return "Interrupted session still has an active turn";
  const turn = session.entries.findLast((entry) => entry.role === "assistant" || entry.role === "user");
  if (turn && hasUnsettledTool(turn)) return "Interrupted turn left a tool running";
}
