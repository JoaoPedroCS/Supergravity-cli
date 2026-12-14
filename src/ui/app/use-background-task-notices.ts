import { useEffect, useRef } from "react";
import type { OrchestratorManager } from "../../acp/orchestrator.js";
import type { SessionStore } from "../../store/session-store.js";
import type { BackgroundTaskSummary, SessionState } from "../../types/acp.js";
import { stripTerminalControls } from "../../util/terminal-text.js";

const MAX_NOTICE_ID_CHARS = 40;
const MAX_NOTICE_PREVIEW_CHARS = 80;
const MAX_NOTICE_ERROR_CHARS = 120;
const MAX_NOTIFIED_IDS = 512;

export function sanitizeBackgroundText(raw: string | undefined, maxChars: number): string {
  if (!raw) return "";
  const clean = stripTerminalControls(raw.replace(/[\r\n\t]+/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function isActiveBackgroundTask(task: BackgroundTaskSummary): boolean {
  return task.status === "queued" || task.status === "running";
}

export function hasActiveBackgroundTasks(session: SessionState | null | undefined): boolean {
  return Boolean(session?.backgroundTasks?.some(isActiveBackgroundTask));
}

export function countActiveBackgroundTasks(store: SessionStore, orchestrator: OrchestratorManager | undefined): number {
  if (orchestrator) {
    return orchestrator.getBackgroundTasks().filter(isActiveBackgroundTask).length;
  }
  let count = 0;
  for (const session of store.listSessions()) {
    if (!session.backgroundTasks) continue;
    for (const task of session.backgroundTasks) {
      if (isActiveBackgroundTask(task)) count += 1;
    }
  }
  return count;
}

export function formatBackgroundTaskNotice(task: BackgroundTaskSummary): { text: string; tone?: "error" } {
  const id = sanitizeBackgroundText(task.taskId, MAX_NOTICE_ID_CHARS) || "task";
  const preview = sanitizeBackgroundText(task.taskPreview, MAX_NOTICE_PREVIEW_CHARS);
  const previewPart = preview ? `: ${preview}` : "";
  const error = sanitizeBackgroundText(task.error, MAX_NOTICE_ERROR_CHARS);
  const errorPart = error ? ` — ${error}` : "";

  switch (task.status) {
    case "completed":
      return {
        text: `Background Builder completed (${id})${previewPart} — ask Planner to check status`,
      };
    case "error":
      return {
        text: `Background Builder failed (${id})${previewPart}${errorPart}`,
        tone: "error",
      };
    case "escalated":
      return {
        text: `Background Builder escalated (${id})${previewPart}${errorPart}`,
        tone: "error",
      };
    case "cancelled":
      return {
        text: `Background Builder cancelled (${id})${previewPart}`,
      };
    default:
      return {
        text: `Background Builder updated (${id})${previewPart}`,
      };
  }
}

/**
 * Subscribe to orchestrator background-task lifecycle events and append exactly one
 * local, sanitized, bounded completion notice to the owning parent session's transcript
 * for each terminal task — even while another session is focused.
 */
export function useBackgroundTaskNotices(store: SessionStore, orchestrator: OrchestratorManager | undefined): void {
  const notifiedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!orchestrator) return;

    const emitOnce = (task: BackgroundTaskSummary): void => {
      if (isActiveBackgroundTask(task)) return;
      const notified = notifiedIdsRef.current;
      if (notified.has(task.taskId)) return;
      if (!store.getSession(task.parentSessionId)) return;

      notified.add(task.taskId);
      if (notified.size > MAX_NOTIFIED_IDS) {
        const oldest = notified.values().next().value;
        if (oldest !== undefined) notified.delete(oldest);
      }

      const { text, tone } = formatBackgroundTaskNotice(task);
      store.appendSystemMessage(task.parentSessionId, text, tone);
    };

    const off = orchestrator.onBackgroundTaskEvent((event) => {
      if (event.type === "terminal") {
        emitOnce(event.task);
      }
    });

    for (const existing of orchestrator.getBackgroundTasks()) {
      if (!isActiveBackgroundTask(existing)) {
        emitOnce(existing);
      }
    }

    return off;
  }, [store, orchestrator]);
}
