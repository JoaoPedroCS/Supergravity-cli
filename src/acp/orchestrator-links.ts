import type { PlannerSessionId, SessionId, SlotId } from "../domain/ids.js";
import type { OrchestratorLink } from "../types/acp.js";
import type { McpBridgeEvent } from "./mcp-server.js";

export type { OrchestratorLink };

interface ConnectionFacts {
  slot: SlotId;
  listed: boolean;
}

export class OrchestratorLinkTracker {
  private readonly connections = new Map<number, ConnectionFacts>();
  private readonly slots = new Map<SlotId, PlannerSessionId | undefined>();
  private readonly published = new Map<SessionId, OrchestratorLink>();

  constructor(private readonly publish: (sessionId: SessionId, link: OrchestratorLink | undefined) => void) {}

  get(sessionId: SessionId): OrchestratorLink | undefined {
    return this.published.get(sessionId);
  }

  getSessionForSlot(slot: SlotId): PlannerSessionId | undefined {
    return this.slots.get(slot);
  }

  hasLiveSlots(): boolean {
    return this.slots.size > 0;
  }

  begin(slot: SlotId): void {
    this.slots.set(slot, undefined);
  }

  bind(slot: SlotId, sessionId: PlannerSessionId): SlotId[] | null {
    if (!this.slots.has(slot)) return null;
    const replaced: SlotId[] = [];
    for (const [existingSlot, existingSession] of this.slots) {
      if (existingSlot !== slot && existingSession === sessionId) {
        replaced.push(existingSlot);
        this.slots.delete(existingSlot);
      }
    }
    if (replaced.length > 0) {
      for (const [connection, facts] of this.connections) {
        if (!this.slots.has(facts.slot)) this.connections.delete(connection);
      }
    }
    this.slots.set(slot, sessionId);
    this.refresh(sessionId, true);
    return replaced;
  }

  onBridgeEvent(event: McpBridgeEvent): void {
    switch (event.event) {
      case "connect":
        if (event.status === "ok" && this.slots.has(event.id)) {
          this.connections.set(event.connection, { slot: event.id, listed: false });
          this.refresh(this.slots.get(event.id));
        }
        return;
      case "tools/list": {
        const facts = this.connections.get(event.connection);
        if (facts && !facts.listed) {
          facts.listed = true;
          this.refresh(this.slots.get(facts.slot));
        }
        return;
      }
      case "disconnect": {
        const facts = this.connections.get(event.connection);
        if (facts) {
          this.connections.delete(event.connection);
          this.refresh(this.slots.get(facts.slot));
        }
      }
    }
  }

  dropSlot(slot: SlotId): void {
    this.slots.delete(slot);
    for (const [connection, facts] of this.connections) {
      if (!this.slots.has(facts.slot)) this.connections.delete(connection);
    }
  }

  dropSession(sessionId: SessionId): void {
    for (const [slot, boundSessionId] of this.slots) {
      if (boundSessionId === sessionId) this.slots.delete(slot);
    }
    for (const [connection, facts] of this.connections) {
      if (!this.slots.has(facts.slot)) this.connections.delete(connection);
    }
    if (this.published.delete(sessionId)) this.publish(sessionId, undefined);
  }

  reset(): void {
    this.connections.clear();
    this.slots.clear();
    const sessions = [...this.published.keys()];
    this.published.clear();
    for (const id of sessions) this.publish(id, undefined);
  }

  private refresh(sessionId: PlannerSessionId | undefined, force = false): void {
    if (sessionId === undefined) return;
    let link: OrchestratorLink = "attached";
    for (const facts of this.connections.values()) {
      if (this.slots.get(facts.slot) !== sessionId) continue;
      link = facts.listed ? "listed" : "connected";
      if (facts.listed) break;
    }
    if (!force && this.published.get(sessionId) === link) return;
    this.published.set(sessionId, link);
    this.publish(sessionId, link);
  }
}
