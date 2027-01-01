import type React from "react";
import { useEffect, useMemo, useRef } from "react";
import type { SessionId } from "../../domain/ids.js";
import type { SessionStore } from "../../store/session-store.js";
import { isEmptyDraft, type DraftBinding, type DraftSnapshot } from "../prompt-editing.js";

export type DraftSlotKey = { kind: "session"; sessionId: SessionId } | { kind: "sessionless" } | { kind: "agents" };

export interface SessionDrafts {
  readDraft(slot: DraftSlotKey): DraftSnapshot | null;
  writeDraft(slot: DraftSlotKey, snapshot: DraftSnapshot | null): void;
  readStash(slot: DraftSlotKey): DraftSnapshot | null;
  writeStash(slot: DraftSlotKey, value: DraftSnapshot | null): void;
  bindingFor(sessionId: SessionId | null): DraftBinding;
  stashRefFor(sessionId: SessionId | null): React.RefObject<DraftSnapshot | null>;
  activeBinding: DraftBinding;
  activeStashRef: React.RefObject<DraftSnapshot | null>;
  agentsBinding: DraftBinding;
  agentsStashRef: React.RefObject<DraftSnapshot | null>;
  pruneSession(sessionId: SessionId): void;
}

interface DraftMemory {
  sessionDrafts: Map<SessionId, DraftSnapshot>;
  sessionStashes: Map<SessionId, DraftSnapshot>;
  sessionlessDraft: DraftSnapshot | null;
  sessionlessStash: DraftSnapshot | null;
  agentsDraft: DraftSnapshot | null;
  agentsStash: DraftSnapshot | null;
}

function slotForSession(sessionId: SessionId | null): DraftSlotKey {
  return sessionId !== null ? { kind: "session", sessionId } : { kind: "sessionless" };
}

function slotId(slot: DraftSlotKey): string {
  return slot.kind === "session" ? `session:${slot.sessionId}` : slot.kind;
}

export function useSessionDrafts(store: SessionStore): SessionDrafts {
  const memoryRef = useRef<DraftMemory | null>(null);
  if (memoryRef.current === null) {
    memoryRef.current = {
      sessionDrafts: new Map(),
      sessionStashes: new Map(),
      sessionlessDraft: null,
      sessionlessStash: null,
      agentsDraft: null,
      agentsStash: null,
    };
  }

  const drafts = useMemo<SessionDrafts>(() => {
    const memory = memoryRef.current!;

    const readDraft = (slot: DraftSlotKey): DraftSnapshot | null => {
      switch (slot.kind) {
        case "session":
          return memory.sessionDrafts.get(slot.sessionId) ?? null;
        case "sessionless":
          return memory.sessionlessDraft;
        case "agents":
          return memory.agentsDraft;
      }
    };

    const writeDraft = (slot: DraftSlotKey, snapshot: DraftSnapshot | null): void => {
      const normalized = snapshot && !isEmptyDraft(snapshot) ? snapshot : null;
      switch (slot.kind) {
        case "session":
          if (normalized === null) {
            memory.sessionDrafts.delete(slot.sessionId);
          } else {
            memory.sessionDrafts.set(slot.sessionId, normalized);
          }
          return;
        case "sessionless":
          memory.sessionlessDraft = normalized;
          return;
        case "agents":
          memory.agentsDraft = normalized;
          return;
      }
    };

    const readStash = (slot: DraftSlotKey): DraftSnapshot | null => {
      switch (slot.kind) {
        case "session":
          return memory.sessionStashes.get(slot.sessionId) ?? null;
        case "sessionless":
          return memory.sessionlessStash;
        case "agents":
          return memory.agentsStash;
      }
    };

    const writeStash = (slot: DraftSlotKey, value: DraftSnapshot | null): void => {
      const normalized = value !== null && !isEmptyDraft(value) ? value : null;
      switch (slot.kind) {
        case "session":
          if (normalized === null) {
            memory.sessionStashes.delete(slot.sessionId);
          } else {
            memory.sessionStashes.set(slot.sessionId, normalized);
          }
          return;
        case "sessionless":
          memory.sessionlessStash = normalized;
          return;
        case "agents":
          memory.agentsStash = normalized;
          return;
      }
    };

    const makeBinding = (readSlot: () => DraftSlotKey): DraftBinding => ({
      slotKey: () => slotId(readSlot()),
      read: () => readDraft(readSlot()),
      write: (snapshot) => writeDraft(readSlot(), snapshot),
    });

    const makeStashRef = (readSlot: () => DraftSlotKey): React.RefObject<DraftSnapshot | null> => ({
      get current() {
        return readStash(readSlot());
      },
      set current(value: DraftSnapshot | null) {
        writeStash(readSlot(), value);
      },
    });

    const pruneSession = (sessionId: SessionId): void => {
      memory.sessionDrafts.delete(sessionId);
      memory.sessionStashes.delete(sessionId);
    };

    const readActiveSlot = () => slotForSession(store.getActiveSessionId());
    const agentsSlot: DraftSlotKey = { kind: "agents" };
    return {
      readDraft,
      writeDraft,
      readStash,
      writeStash,
      bindingFor: (sessionId) => {
        const slot = slotForSession(sessionId);
        return makeBinding(() => slot);
      },
      stashRefFor: (sessionId) => {
        const slot = slotForSession(sessionId);
        return makeStashRef(() => slot);
      },
      activeBinding: makeBinding(readActiveSlot),
      activeStashRef: makeStashRef(readActiveSlot),
      agentsBinding: makeBinding(() => agentsSlot),
      agentsStashRef: makeStashRef(() => agentsSlot),
      pruneSession,
    };
  }, [store]);

  useEffect(() => {
    const memory = memoryRef.current!;
    const pruneClosed = () => {
      for (const sessionId of memory.sessionDrafts.keys()) {
        if (!store.getSession(sessionId)) {
          memory.sessionDrafts.delete(sessionId);
        }
      }
      for (const sessionId of memory.sessionStashes.keys()) {
        if (!store.getSession(sessionId)) {
          memory.sessionStashes.delete(sessionId);
        }
      }
    };
    const unsubActive = store.subscribeActive(pruneClosed);
    const unsubBadges = store.subscribeBadges(pruneClosed);
    const unsubDrops = store.subscribeTranscriptDrops((sessionId) => {
      queueMicrotask(() => {
        if (!store.getSession(sessionId)) {
          drafts.pruneSession(sessionId);
        }
      });
    });
    return () => {
      unsubActive();
      unsubBadges();
      unsubDrops();
    };
  }, [store, drafts]);

  return drafts;
}
