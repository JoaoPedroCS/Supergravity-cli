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
  permission: PendingPermission;
  resolve: (response: RequestPermissionResponse) => void;
  cleanup?: () => void;
}

/**
 * Tracks pending `session/request_permission` prompts per session in FIFO order
 * and mediates approval, cancellation, and abort cleanup with the `SessionStore`.
 */
export class PermissionBroker {
  private readonly store: SessionStore;
  private readonly pending = new Map<string, PendingPermissionEntry[]>();
  private nextRequestId = 0;

  constructor(store: SessionStore) {
    this.store = store;
  }

  private syncStore(sessionId: string): void {
    const queue = this.pending.get(sessionId);
    const head = queue?.[0];
    if (!head) {
      if (this.store.getSession(sessionId)?.pendingPermission != null) {
        this.store.setPendingPermission(sessionId, null);
      }
      return;
    }
    this.store.setPendingPermission(sessionId, {
      ...head.permission,
      queuePosition: 1,
      queueLength: queue.length,
    });
  }

  handleRequest(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (signal.aborted || !isRecord(params) || typeof params.sessionId !== "string") {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    const { sessionId, toolCall, options } = params;

    return new Promise<RequestPermissionResponse>((resolve) => {
      let settled = false;
      const settle = (response: RequestPermissionResponse) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(response);
      };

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
      const permission: PendingPermission = {
        sessionId,
        toolCallId:
          typeof toolCallRecord?.toolCallId === "string" ? toolCallRecord.toolCallId : "",
        requestId: String(++this.nextRequestId),
        ...(typeof toolCallRecord?.title === "string" ? { title: toolCallRecord.title } : {}),
        ...(typeof toolCallRecord?.name === "string" ? { name: toolCallRecord.name } : {}),
        ...(toolCallRecord?.rawInput !== undefined ? { rawInput: toolCallRecord.rawInput } : {}),
        ...(content.length > 0 ? { content } : {}),
        options: mappedOptions,
      };

      const onAbort = () => {
        const queue = this.pending.get(sessionId);
        if (queue) {
          const index = queue.indexOf(entry);
          if (index !== -1) {
            queue.splice(index, 1);
            if (queue.length === 0) {
              this.pending.delete(sessionId);
            }
            this.syncStore(sessionId);
          }
        }
        settle({ outcome: { outcome: "cancelled" } });
      };

      const entry: PendingPermissionEntry = {
        permission,
        resolve: settle,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      };

      signal.addEventListener("abort", onAbort, { once: true });
      const queue = this.pending.get(sessionId);
      if (queue) {
        queue.push(entry);
      } else {
        this.pending.set(sessionId, [entry]);
      }
      this.syncStore(sessionId);
    });
  }

  /**
   * Answer the request at the head of the session's queue. With `requestId`, the answer is
   * dropped unless that request is still the head, so it never lands on one the user didn't see.
   */
  resolve(sessionId: string, outcome: RequestPermissionOutcome, requestId?: string): void {
    const queue = this.pending.get(sessionId);
    if (requestId !== undefined && queue?.[0]?.permission.requestId !== requestId) {
      return;
    }
    const entry = queue?.shift();
    if (queue && queue.length === 0) {
      this.pending.delete(sessionId);
    }
    if (entry) {
      entry.cleanup?.();
      entry.resolve({ outcome });
    }
    this.syncStore(sessionId);
  }

  cancelSession(sessionId: string): void {
    const queue = this.pending.get(sessionId);
    this.pending.delete(sessionId);
    if (queue) {
      for (const entry of queue) {
        entry.cleanup?.();
        entry.resolve({ outcome: { outcome: "cancelled" } });
      }
    }
    this.syncStore(sessionId);
  }

  cancelAll(): void {
    for (const sessionId of [...this.pending.keys()]) {
      this.cancelSession(sessionId);
    }
  }
}
