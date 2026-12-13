/**
 * Per-agent connection state (connecting, connected, needs sign-in, error)
 * and the `connection` slice the views show for the active agent.
 */

import type { AgentClient, Disposable } from "../protocol";
import type { HostStateStore } from "./hostState";
import type { ConnState } from "./workbenchDeps";

export class Connections {
  private readonly conns = new Map<string, ConnState>();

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
   */
  watch(agentId: string, client: AgentClient): Disposable {
    const current = () => this.conns.get(agentId)?.client === client;
    const auth = client.onAuthStatus((st) => {
      if (!current()) return;
      const status = this.get(agentId).status;
      if (st.state === "unauthenticated" && status !== "auth_required") this.set(agentId, { status: "auth_required", detail: "Signed out.", client });
      else if (st.state === "authenticated" && status === "auth_required") this.set(agentId, { status: "connected", client });
    });
    const exit = client.onExit(() => {
      exit.dispose();
      auth.dispose();
      if (!current()) return;
      this.conns.set(agentId, { status: "disconnected" });
      if (agentId === this.active()) this.publish();
    });
    return {
      dispose: () => {
        exit.dispose();
        auth.dispose();
      },
    };
  }
}
