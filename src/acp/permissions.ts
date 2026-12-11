import type {
  RequestPermissionOutcome,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { SessionStore } from "../store/session-store.js";
import type { PendingPermission, PermissionOption } from "../types/acp.js";
import { isRecord } from "../util/guards.js";
import { normalizePermissionContent } from "./session-config.js";

interface PendingPermissionEntry {
  resolve: (response: RequestPermissionResponse) => void;
  cleanup?: () => void;
}

/**
 * Tracks pending `session/request_permission` prompts per session and mediates
 * approval, cancellation, and abort cleanup with the `SessionStore`.
 */
export class PermissionBroker {
  private readonly store: SessionStore;
  private readonly pending = new Map<string, PendingPermissionEntry>();

  constructor(store: SessionStore) {
    this.store = store;
  }

  handleRequest(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (signal.aborted || !isRecord(params) || typeof params.sessionId !== "string") {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const { sessionId, toolCall, options } = params;
    this.resolve(sessionId, { outcome: "cancelled" });

    return new Promise<RequestPermissionResponse>((resolve) => {
      let settled = false;
      const settle = (response: RequestPermissionResponse) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(response);
      };

      const onAbort = () => {
        if (this.pending.get(sessionId)?.resolve === settle) {
          this.pending.delete(sessionId);
          this.store.setPendingPermission(sessionId, null);
        }
        settle({ outcome: { outcome: "cancelled" } });
      };

      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(sessionId, {
        resolve: settle,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      });

      const mappedOptions: PermissionOption[] = Array.isArray(options)
        ? options.flatMap((opt) =>
            isRecord(opt) &&
            typeof opt.optionId === "string" &&
            typeof opt.name === "string" &&
            typeof opt.kind === "string"
              ? [{ optionId: opt.optionId, name: opt.name, kind: opt.kind }]
              : [],
          )
        : [];

      const toolCallRecord = isRecord(toolCall) ? toolCall : undefined;
      const content = normalizePermissionContent(toolCallRecord?.content);
      this.store.setPendingPermission(sessionId, {
        sessionId,
        toolCallId:
          typeof toolCallRecord?.toolCallId === "string" ? toolCallRecord.toolCallId : "",
        ...(typeof toolCallRecord?.title === "string" ? { title: toolCallRecord.title } : {}),
        ...(typeof toolCallRecord?.name === "string" ? { name: toolCallRecord.name } : {}),
        ...(toolCallRecord?.rawInput !== undefined ? { rawInput: toolCallRecord.rawInput } : {}),
        ...(content.length > 0 ? { content } : {}),
        options: mappedOptions,
      });
    });
  }

  /**
   * Answer the session's pending request. With `shown`, the answer is dropped
   * unless that exact request is still pending, so it never lands on a newer one.
   */
  resolve(sessionId: string, outcome: RequestPermissionOutcome, shown?: PendingPermission): void {
    if (shown && this.store.getSession(sessionId)?.pendingPermission !== shown) {
      return;
    }
    const entry = this.pending.get(sessionId);
    if (entry) {
      this.pending.delete(sessionId);
      entry.cleanup?.();
      entry.resolve({ outcome });
    }
    if (this.store.getSession(sessionId)?.pendingPermission != null) {
      this.store.setPendingPermission(sessionId, null);
    }
  }

  cancelAll(): void {
    for (const sessionId of [...this.pending.keys()]) {
      this.resolve(sessionId, { outcome: "cancelled" });
    }
  }
}
