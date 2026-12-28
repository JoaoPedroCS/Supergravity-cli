import { useEffect, useRef } from "react";
import type { QuotaManager } from "../../acp/quota.js";
import type { SessionState } from "../../types/acp.js";

export function useQuotaAfterTurn(
  activeSession: Pick<SessionState, "sessionId" | "status"> | null,
  quotaManager: QuotaManager | undefined,
): void {
  const prevTurnRef = useRef<{ id: string | null; status: string | null }>({
    id: null,
    status: null,
  });
  const id = activeSession?.sessionId ?? null;
  const status = activeSession?.status ?? null;
  useEffect(() => {
    const prev = prevTurnRef.current;
    prevTurnRef.current = { id, status };
    if (
      prev.id === id &&
      (prev.status === "thinking" || prev.status === "working") &&
      (status === "done" || status === "idle")
    ) {
      quotaManager?.notifyTurnCompleted();
    }
  }, [id, status, quotaManager]);
}
