import type { OrchestratorLink } from "../types/acp.js";
import type { McpBridgeEvent } from "./mcp-server.js";

export type { OrchestratorLink };

interface ConnectionFacts {
  /** The slot or session id the shim authenticated with. */
  key: string;
  listed: boolean;
}

/**
 * The three attachment facts per Planner session: attached (the session request that
 * carried the shim succeeded), connected (a shim authenticated for it and is still open)
 * and listed (agy called `tools/list` on that connection).
 *
 * A new session's shim authenticates with its slot id and can connect and list before
 * `session/new` answers, so connections are kept by the id they used; `bind` maps a slot to
 * its session, which then sees the facts recorded on the slot.
 */
export class OrchestratorLinkTracker {
  private readonly connections = new Map<number, ConnectionFacts>();
  private readonly slots = new Map<string, string>();
  private readonly attached = new Set<string>();
  private readonly published = new Map<string, OrchestratorLink | undefined>();

  constructor(private readonly publish: (sessionId: string, link: OrchestratorLink | undefined) => void) {}

  get(sessionId: string): OrchestratorLink | undefined {
    if (!this.attached.has(sessionId)) return undefined;
    let connected = false;
    for (const facts of this.connections.values()) {
      if (this.resolve(facts.key) !== sessionId) continue;
      if (facts.listed) return "listed";
      connected = true;
    }
    return connected ? "connected" : "attached";
  }

  onBridgeEvent(event: McpBridgeEvent): void {
    switch (event.event) {
      case "connect":
        if (event.status === "ok") {
          this.connections.set(event.connection, { key: event.id, listed: false });
          this.refresh(this.resolve(event.id));
        }
        return;
      case "tools/list": {
        const facts = this.connections.get(event.connection);
        if (facts && !facts.listed) {
          facts.listed = true;
          this.refresh(this.resolve(facts.key));
        }
        return;
      }
      case "disconnect": {
        const facts = this.connections.get(event.connection);
        if (facts) {
          this.connections.delete(event.connection);
          this.refresh(this.resolve(facts.key));
        }
        return;
      }
      default:
        return;
    }
  }

  /** A new or forked session's request with the shim succeeded: the slot is now that session. */
  bind(slotId: string, sessionId: string): void {
    this.slots.set(slotId, sessionId);
    this.markAttached(sessionId);
  }

  /** A load (or other request with the shim, keyed by the session id itself) succeeded. */
  markAttached(sessionId: string): void {
    this.attached.add(sessionId);
    this.refresh(sessionId, true);
  }

  /** A failed slot, or a closed session: its facts go, and no session inherits them. */
  drop(id: string): void {
    for (const [connection, facts] of this.connections) {
      if (facts.key === id || this.resolve(facts.key) === id) this.connections.delete(connection);
    }
    for (const [slot, sessionId] of this.slots) {
      if (slot === id || sessionId === id) this.slots.delete(slot);
    }
    if (this.attached.delete(id)) this.refresh(id);
    this.published.delete(id);
  }

  /** agy went away: every shim is gone, and only a new request attaches again. */
  reset(): void {
    const sessions = [...this.attached];
    this.connections.clear();
    this.slots.clear();
    this.attached.clear();
    for (const sessionId of sessions) this.refresh(sessionId);
  }

  private resolve(key: string): string {
    return this.slots.get(key) ?? key;
  }

  /** Publish the session's state when it changed, or always when `force` (after an upsert). */
  private refresh(sessionId: string, force = false): void {
    const link = this.get(sessionId);
    if (!force && this.published.get(sessionId) === link) return;
    this.published.set(sessionId, link);
    this.publish(sessionId, link);
  }
}
