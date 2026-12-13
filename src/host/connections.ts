/**
 * Per-agent connection state (connecting, connected, needs sign-in, error)
 * and the `connection` slice the views show for the active agent.
 */

import type { AgentClient, Disposable } from "../protocol";
import type { HostStateStore } from "./hostState";
import type { ConnState } from "./workbenchDeps";

export class Connections implements Disposable {
  private readonly conns = new Map<string, ConnState>();
  /** Exit listeners of live clients; each leaves when its client exits, so restarts do not pile up. */
  private readonly exits = new Map<AgentClient, Disposable>();

  constructor(
    private readonly state: HostStateStore,
    private readonly active: () => string | null,
  ) {}

  get(agentId: string): ConnState {
    return this.conns.get(agentId) ?? { status: "disconnected" };
  }

  /** Record an agent's state; the client is kept when `c` names none. */
  set(agentId: string, c: ConnState): void {
    const prev = this.conns.get(agentId);
    this.conns.set(agentId, { ...c, client: c.client ?? prev?.client });
    if (agentId === this.active()) this.publish();
  }

  /** Publish the active agent's connection. */
  publish(): void {
    const agentId = this.active();
    const c = agentId ? this.get(agentId) : undefined;
    const client = c?.client;
    this.state.set("connection", {
      agentId,
      status: c?.status ?? "disconnected",
      ...(c?.status === "connected" && client ? { detail: client.agentInfo.title ?? client.agentInfo.name } : c?.detail ? { detail: c.detail } : {}),
      ...(client ? { protocol: client.protocol } : {}),
      authMethods: c?.status === "auth_required" && client ? client.authMethods : [],
    });
  }

  /**
   * Follow `client` while it is the agent's current client: disconnected
   * once it exits; asking for sign-in when it reports being signed out
   * (`auth/status_update`), connected again when it reports being signed in.
   * Each client is watched once, and its listeners go when it exits.
   */
  watch(agentId: string, client: AgentClient): void {
    if (this.exits.has(client)) return;
    const current = () => this.conns.get(agentId)?.client === client;
    const auth = client.onAuthStatus((st) => {
      if (!current()) return;
      const status = this.get(agentId).status;
      if (st.state === "unauthenticated" && status !== "auth_required") this.set(agentId, { status: "auth_required", detail: "Signed out.", client });
      else if (st.state === "authenticated" && status === "auth_required") this.set(agentId, { status: "connected", client });
    });
    const exit = client.onExit(() => {
      this.unwatch(client);
      if (!current()) return;
      this.conns.set(agentId, { status: "disconnected" });
      if (agentId === this.active()) this.publish();
    });
    this.exits.set(client, {
      dispose: () => {
        exit.dispose();
        auth.dispose();
      },
    });
  }

  private unwatch(client: AgentClient): void {
    this.exits.get(client)?.dispose();
    this.exits.delete(client);
  }

  /** Clients still watched. */
  get watching(): number {
    return this.exits.size;
  }

  dispose(): void {
    for (const s of this.exits.values()) s.dispose();
    this.exits.clear();
  }
}
