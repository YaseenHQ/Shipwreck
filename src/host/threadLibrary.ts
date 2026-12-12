/**
 * The thread library: stored thread metadata, titles, the sessions that back
 * a thread, and the handoff prelude a thread needs when it moves to another
 * agent. The workbench owns sessions and agents; this owns what is stored.
 *
 * No "vscode" import.
 */

import type { ThreadMeta } from "../types";
import type { AgentClient, Entry } from "../protocol";
import { buildHandoffInput, buildTranscript, handoffPrelude } from "../engine/handoffInput";
import type { Prelude } from "../engine/turns";
import type { ThreadState } from "./hostState";
import { VIEW_TAIL, type WorkbenchDeps } from "./workbenchDeps";

export type ThreadLibraryDeps = Pick<
  WorkbenchDeps,
  "registry" | "agents" | "store" | "state" | "ui" | "clock" | "roots" | "writeTranscript" | "focused" | "carryContext"
> & { newId: () => string };

export class ThreadLibrary {
  /** Threads with no stored meta yet. */
  readonly drafts = new Set<string>();

  constructor(private readonly d: ThreadLibraryDeps) {}

  /** What a view shows of a thread besides its transcript. */
  state(threadId: string): ThreadState {
    const t = this.d.registry.get(threadId);
    const client = t?.binding?.client;
    return {
      session: t?.slice() ?? null,
      caps: client ? { ...client.caps, protocol: client.protocol } : null,
      queue: t ? [...t.queue.items] : [],
      background: t?.background ?? null,
    };
  }

  /** The newest entries a joining view gets; older ones come by `tx.page`. */
  tail(threadId: string): { entries: Entry[]; hasMore: boolean } {
    const all = this.d.registry.get(threadId)?.transcript.entries ?? [];
    const entries = all.slice(-VIEW_TAIL);
    return { entries, hasMore: all.length > entries.length };
  }

  /** The ACP session bound to a thread. */
  sessionOf(threadId: string): string | undefined {
    return this.d.registry.get(threadId)?.binding?.sessionId;
  }

  rename(threadId: string, title: string): void {
    const t = title.trim();
    if (!t || !this.d.store.getMeta(threadId)) return;
    this.d.store.updateMeta(threadId, { title: t, titleIsUser: true });
    this.publish();
    const b = this.d.registry.get(threadId)?.binding;
    if (b?.client.caps.title && b.client.setTitle) void b.client.setTitle(b.sessionId, t).catch(() => undefined);
  }

  update(threadId: string, patch: Pick<Partial<ThreadMeta>, "pinned" | "archived">): void {
    if (!this.d.store.getMeta(threadId)) return;
    this.d.store.updateMeta(threadId, patch);
    this.publish();
  }

  /** Publish the thread list (also after outside changes, such as the scope setting). */
  publish(): void {
    const focused = this.d.focused();
    this.d.state.update("threads", {
      list: this.d.store.listMeta(),
      activeThreadId: focused && !this.drafts.has(focused) ? focused : undefined,
    });
  }

  /** Ask, then delete a thread and its session; false when it stays. */
  async delete(threadId: string): Promise<boolean> {
    const meta = this.d.store.getMeta(threadId);
    if (!meta) return false;
    if (this.d.registry.get(threadId)?.turns.busy) {
      this.d.ui.toast("info", "Stop the agent working in this thread first.");
      return false;
    }
    const client = this.d.registry.get(threadId)?.binding?.client;
    const remote = client?.caps.delete && client.delete ? this.sessionOf(threadId) : undefined;
    const choice = await this.d.ui.confirm(`Delete "${meta.title}"?`, "Delete", ...(remote ? ["Delete everywhere"] : []));
    if (!choice) return false;
    if (choice === "Delete everywhere" && remote && client?.delete) await client.delete(remote).catch(() => undefined);
    await this.d.registry.forget(threadId, { closeSession: true });
    this.d.store.unpin?.(threadId);
    await this.d.store.deleteThread(threadId);
    return true;
  }

  /** Publish an agent's own sessions for import, while `current()` holds. */
  async publishNativeSessions(client: AgentClient, all: boolean | undefined, current: () => boolean): Promise<void> {
    if (!client.caps.list) return;
    const sessions: { sessionId: string; title?: string | null; cwd: string; updatedAt?: string | null }[] = [];
    try {
      for await (const s of client.list(all ? {} : { cwd: this.d.roots()[0] })) {
        sessions.push({ sessionId: s.sessionId, title: s.title, cwd: s.cwd, updatedAt: s.updatedAt });
        if (sessions.length >= 500) break;
      }
    } catch {
      return;
    }
    if (current()) this.d.state.update("threads", { nativeSessions: sessions });
  }

  /** The id of a thread over an agent's own session, stored on first import. */
  importMeta(agentId: string, sessionId: string, title: string | undefined): string {
    const id = `imp:${agentId}:${sessionId}`;
    if (!this.d.store.getMeta(id)) {
      const now = this.d.clock.now();
      this.d.store.putMeta({
        id,
        title: title?.trim() || "Untitled chat",
        workspace: this.d.roots()[0],
        createdAt: now,
        updatedAt: now,
        agents: [agentId],
        backing: [{ agentId, sessionId, coveredEntries: 0, lastUsedAt: now }],
        source: { kind: "acp-import", agentId, sessionId },
      });
      this.publish();
    }
    return id;
  }

  /** The thread's stored meta, created on its first prompt. */
  ensureMeta(threadId: string, agentId: string, sessionId: string, firstPrompt: string): ThreadMeta {
    const have = this.d.store.getMeta(threadId);
    if (have) {
      if (!have.agents.includes(agentId)) this.d.store.updateMeta(threadId, { agents: [...have.agents, agentId] });
      this.noteBacking(threadId, agentId, sessionId);
      return this.d.store.getMeta(threadId)!;
    }
    const now = this.d.clock.now();
    const meta: ThreadMeta = {
      id: threadId,
      title: firstPrompt.trim().replace(/\s+/g, " ").slice(0, 60) || "Untitled chat",
      workspace: this.d.roots()[0],
      createdAt: now,
      updatedAt: now,
      agents: [agentId],
      backing: [{ agentId, sessionId, coveredEntries: 0, lastUsedAt: now }],
    };
    this.drafts.delete(threadId);
    this.d.store.putMeta(meta);
    this.d.store.pin?.(threadId);
    this.publish();
    return meta;
  }

  /** Record the session backing a thread for an agent; `covered` is how many entries it has seen. */
  noteBacking(threadId: string, agentId: string, sessionId: string, covered?: number): void {
    const meta = this.d.store.getMeta(threadId);
    if (!meta) return;
    const now = this.d.clock.now();
    const keep = meta.backing.filter((b) => b.agentId !== agentId || b.sessionId === sessionId);
    const cur = keep.find((b) => b.sessionId === sessionId && b.agentId === agentId);
    const next = cur
      ? keep.map((b) => (b === cur ? { ...b, lastUsedAt: now, coveredEntries: covered ?? b.coveredEntries } : b))
      : [...keep, { agentId, sessionId, coveredEntries: covered ?? 0, lastUsedAt: now }];
    const agents = meta.agents.includes(agentId) ? meta.agents : [...meta.agents, agentId];
    this.d.store.updateMeta(threadId, { backing: next, agents });
  }

  /** What a send to `agentId` must carry so the agent sees the thread's history it missed. */
  async handoff(threadId: string, meta: ThreadMeta, agentId: string, entries: readonly Entry[]): Promise<Prelude | undefined> {
    const backing = meta.backing.find((b) => b.agentId === agentId && b.sessionId === this.sessionOf(threadId));
    const since = Math.min(backing?.coveredEntries ?? 0, entries.length);
    const others = meta.agents.some((a) => a !== agentId) || entries.slice(since).some((e) => e.kind === "handoff");
    if (since >= entries.length || !others || this.d.carryContext?.() === false) return undefined;
    const name = (id: string) => this.d.agents.name(id);
    const h = buildHandoffInput(entries, { firstAgentId: meta.agents[0], agentName: name, since });
    if (!h) return undefined;
    const uri = await this.d.writeTranscript(threadId, buildTranscript(entries, { firstAgentId: meta.agents[0], agentName: name }));
    return handoffPrelude(h, { id: this.d.newId(), toAgentId: agentId, transcriptUri: uri, now: this.d.clock.now() });
  }

  /** A title the agent set, unless the user named the thread. */
  agentTitle(threadId: string, title: string): void {
    const meta = this.d.store.getMeta(threadId);
    if (!meta || meta.titleIsUser || meta.title === title) return;
    this.d.store.updateMeta(threadId, { title });
    this.publish();
  }
}
