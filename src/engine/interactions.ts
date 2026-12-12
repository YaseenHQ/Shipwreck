/**
 * InteractionBroker: permission requests and elicitations from agents.
 *
 * - The card entry is created and registered before anything else, so a
 *   notification only mirrors the card and races it; whichever answers
 *   first wins and the other is dismissed.
 * - The request's AbortSignal (`$/cancel_request`, session close) dismisses
 *   the card with `cancelled`.
 * - Requests from a child session show in the parent's thread.
 * - Pending cards are counted per thread, so "does this thread need input"
 *   is O(1).
 * - Card keys are minted fresh: a requestId is unique per client only, and a
 *   restarted or resumed agent counts from 0 again, so keying cards by it
 *   would overwrite older cards in the thread.
 */

import type {
  ElicitationAnswer,
  ElicitationAsk,
  Entry,
  EntryKey,
  PermissionAnswer,
  PermissionAsk,
  PermissionOption,
} from "../protocol";
import { entryKey } from "./transcript";
import { PermissionPolicy, revealInvisible, type PolicySettings } from "./policy";

/** Where cards go. Implemented by the session registry. */
export interface CardSink {
  /** The thread a session's cards go to (a child's go to its parent's), plus the session and its parents, nearest first. */
  route(sessionId: string): { threadId: string; sessionIds: string[]; child?: string } | undefined;
  upsert(threadId: string, entry: Entry): void;
  patch(threadId: string, key: EntryKey, fields: Partial<Entry>): void;
}

export interface InteractionOptions {
  sink: CardSink;
  policy: PermissionPolicy;
  settings: () => PolicySettings;
  now: () => number;
  /** Unique across runs: card keys are built from it. */
  newId: () => string;
  /**
   * Shows a notification for a permission card that is already in the
   * transcript. It races the card; an undefined answer means "no answer here".
   * The signal aborts when the card is answered elsewhere.
   */
  mirror?: (card: { threadId: string; entry: Entry }, signal: AbortSignal) => Promise<PermissionAnswer | undefined>;
}

interface Pending {
  threadId: string;
  key: EntryKey;
  sessionId: string;
  requestId: string;
  seq: number;
  kind: "permission" | "elicitation";
  options: PermissionOption[];
  settle: (answer: PermissionAnswer | ElicitationAnswer, outcome?: "completed") => void;
}

const isWebUrl = (url: string): boolean => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
};

export class InteractionBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly perThread = new Map<string, number>();
  private readonly urlCards = new Map<string, { threadId: string; key: EntryKey }>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  constructor(private readonly o: InteractionOptions) {}

  /* ---------- queries ---------- */

  /** Pending cards in a thread. */
  pendingIn(threadId: string): number {
    return this.perThread.get(threadId) ?? 0;
  }

  /** Threads with at least one pending card. */
  threadsNeedingInput(): string[] {
    return [...this.perThread.keys()];
  }

  onDidChange(cb: () => void): { dispose(): void } {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  /* ---------- ClientHandlers ---------- */

  requestPermission(req: PermissionAsk, signal: AbortSignal): Promise<PermissionAnswer> {
    const cancelled: PermissionAnswer = { outcome: "cancelled" };
    if (signal.aborted) return Promise.resolve(cancelled);
    const route = this.o.sink.route(req.sessionId);
    if (!route) return Promise.resolve(cancelled);
    const auto = this.o.policy.decide(req, this.o.settings(), route.sessionIds);
    if (auto) return Promise.resolve(auto);

    const key = this.cardKey("permission", req.requestId, route.child);
    const subject =
      req.subject?.type === "command" ? { ...req.subject, command: revealInvisible(req.subject.command) } : req.subject;
    const entry: Entry = {
      key,
      kind: "permission",
      requestId: req.requestId,
      title: revealInvisible(req.title),
      ...(req.description ? { description: revealInvisible(req.description) } : {}),
      ...(subject ? { subject } : {}),
      options: req.options,
      ...(req.subject?.type === "tool_call" ? { toolCallId: req.subject.toolCallId } : {}),
      ...(req.subject?.type === "command" && req.subject.toolCallId ? { toolCallId: req.subject.toolCallId } : {}),
      ts: this.o.now(),
      ...(route.child ? { sessionId: route.child } : {}),
    };
    return new Promise<PermissionAnswer>((resolve) => {
      const mirrorAbort = new AbortController();
      const id = this.register(
        { threadId: route.threadId, key, sessionId: req.sessionId, requestId: req.requestId, kind: "permission", options: req.options },
        entry,
        (answer) => {
          const a = answer as PermissionAnswer;
          mirrorAbort.abort();
          this.o.sink.patch(route.threadId, key, { outcome: a });
          resolve(a);
        },
      );
      signal.addEventListener("abort", () => this.settle(id, cancelled), { once: true });
      // The card is in place; only now may a notification mirror it.
      void this.o
        .mirror?.({ threadId: route.threadId, entry }, mirrorAbort.signal)
        .then((a) => {
          if (a && (a.outcome === "cancelled" || req.options.some((o) => o.optionId === a.optionId))) this.settle(id, a);
        })
        .catch(() => undefined);
    });
  }

  elicit(req: ElicitationAsk, signal: AbortSignal): Promise<ElicitationAnswer> {
    if (signal.aborted) return Promise.resolve({ action: "cancel" });
    const route = req.sessionId ? this.o.sink.route(req.sessionId) : undefined;
    if (!route) return Promise.resolve({ action: "cancel" });
    if (req.mode === "url" && !isWebUrl(req.url)) return Promise.resolve({ action: "decline" });

    const key = this.cardKey("elicitation", req.requestId, route.child);
    const entry: Entry = {
      key,
      kind: "elicitation",
      requestId: req.requestId,
      mode: req.mode,
      message: revealInvisible(req.message),
      ...(req.mode === "form" ? { schema: req.schema } : { url: req.url, elicitationId: req.elicitationId }),
      ts: this.o.now(),
      ...(route.child ? { sessionId: route.child } : {}),
    };
    if (req.mode === "url") this.urlCards.set(req.elicitationId, { threadId: route.threadId, key });
    return new Promise<ElicitationAnswer>((resolve) => {
      const id = this.register(
        { threadId: route.threadId, key, sessionId: req.sessionId!, requestId: req.requestId, kind: "elicitation", options: [] },
        entry,
        (answer, outcome) => {
          const a = answer as ElicitationAnswer;
          const done = outcome ?? (a.action === "accept" ? "accepted" : a.action === "decline" ? "declined" : "cancelled");
          this.o.sink.patch(route.threadId, key, { outcome: done });
          resolve(a);
        },
      );
      signal.addEventListener("abort", () => this.settle(id, { action: "cancel" }), { once: true });
    });
  }

  /* ---------- answers ---------- */

  /** The user picked an option on a card; no option means dismiss. Returns false for a stale or unknown card. */
  answerPermission(threadId: string, key: EntryKey, optionId?: string): boolean {
    const id = this.id(threadId, key);
    const p = this.pending.get(id);
    if (p?.kind !== "permission") return false;
    if (optionId === undefined) return this.settle(id, { outcome: "cancelled" });
    if (!p.options.some((o) => o.optionId === optionId)) return false;
    return this.settle(id, { outcome: "selected", optionId });
  }

  answerElicitation(threadId: string, key: EntryKey, answer: ElicitationAnswer): boolean {
    const id = this.id(threadId, key);
    if (this.pending.get(id)?.kind !== "elicitation") return false;
    const a: ElicitationAnswer =
      answer.action === "accept" || answer.action === "decline" ? answer : { action: "cancel" };
    return this.settle(id, a);
  }

  /**
   * Keyboard approval: answer the newest pending permission card of a thread.
   * Approve picks "allow once" (else "allow always"); reject picks "reject
   * once" (else "reject always", else dismisses).
   */
  respondNewest(threadId: string, verdict: "approve" | "reject"): boolean {
    let newest: Pending | undefined;
    for (const p of this.pending.values()) {
      if (p.threadId === threadId && p.kind === "permission" && (!newest || p.seq > newest.seq)) newest = p;
    }
    if (!newest) return false;
    const kinds = verdict === "approve" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
    const opt = kinds.map((k) => newest.options.find((o) => o.kind === k)).find(Boolean);
    if (!opt && verdict === "approve") return false;
    return this.answerPermission(threadId, newest.key, opt?.optionId);
  }

  /** `elicitation/complete` for any session: the URL flow finished out of band. */
  completeElicitation(elicitationId: string): boolean {
    const card = this.urlCards.get(elicitationId);
    if (!card) return false;
    this.urlCards.delete(elicitationId);
    const id = this.id(card.threadId, card.key);
    if (this.pending.has(id)) return this.settle(id, { action: "accept" }, "completed");
    this.o.sink.patch(card.threadId, card.key, { outcome: "completed" });
    return true;
  }

  /** Dismiss every pending card of these sessions (cancel, close, agent exit): ACP requires a cancelled answer. */
  cancelSessions(sessionIds: Iterable<string>): void {
    const ids = new Set(sessionIds);
    for (const [id, p] of [...this.pending]) {
      if (ids.has(p.sessionId)) this.settle(id, p.kind === "permission" ? { outcome: "cancelled" } : { action: "cancel" });
    }
  }

  /* ---------- internals ---------- */

  private id(threadId: string, key: EntryKey): string {
    return `${threadId}\n${key}`;
  }

  private cardKey(kind: "permission" | "elicitation", requestId: string, child?: string): EntryKey {
    return entryKey(kind, `${requestId}.${this.o.newId()}`, child);
  }

  private register(p: Omit<Pending, "seq" | "settle">, entry: Entry, done: Pending["settle"]): string {
    const id = this.id(p.threadId, p.key);
    // A request id reused by the same session while its card is pending: the older request is superseded.
    for (const [oldId, old] of [...this.pending]) {
      if (old.sessionId === p.sessionId && old.requestId === p.requestId && old.kind === p.kind) {
        this.settle(oldId, old.kind === "permission" ? { outcome: "cancelled" } : { action: "cancel" });
      }
    }
    this.o.sink.upsert(p.threadId, entry);
    this.pending.set(id, { ...p, seq: ++this.seq, settle: done });
    this.perThread.set(p.threadId, (this.perThread.get(p.threadId) ?? 0) + 1);
    this.changed();
    return id;
  }

  private settle(id: string, answer: PermissionAnswer | ElicitationAnswer, outcome?: "completed"): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    const n = (this.perThread.get(p.threadId) ?? 1) - 1;
    if (n > 0) this.perThread.set(p.threadId, n);
    else this.perThread.delete(p.threadId);
    p.settle(answer, outcome);
    this.changed();
    return true;
  }

  private changed(): void {
    for (const cb of this.listeners) cb();
  }
}
