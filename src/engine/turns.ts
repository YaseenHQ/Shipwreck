/**
 * TurnRunner: the prompt lifecycle of one thread's session.
 *
 * - Busy is derived from `state` events (plus local sends not yet answered),
 *   so agent-initiated and resumed work counts as busy. `unknown` is busy;
 *   `requires_action` is surfaced; a repeated `idle` is not a new completion.
 * - Each submission gets one idempotency key, reused on retry. A send whose
 *   answer was lost is never resent by itself: the user decides.
 * - The ChangeTrackerPort fence is awaited before the prompt goes out.
 * - Cancel ladder: `cancel()`, unfinished foreground tools marked cancelled,
 *   pending cards dismissed; after CANCEL_GRACE_MS without idle the session
 *   is flagged unresponsive (the UI unlocks and offers a restart).
 * - Sends while busy wait in the local queue, which drains on idle. On v2,
 *   "send now" steers the running turn instead.
 */

import type { Attachment } from "../types";
import type {
  AgentClient,
  ChangeTrackerPort,
  Clock,
  ContentBlock,
  Disposable,
  DomainEvent,
  Entry,
  EntryKey,
  Fence,
  ProtocolVersion,
  SessionState,
  StopReason,
  TxOp,
} from "../protocol";
import type { BuiltPrompt } from "./prompt";
import type { PromptQueue } from "./queue";
import { entryKey, type Transcript } from "./transcript";

/** How long a cancelled turn may take to reach idle before the session counts as unresponsive. */
export const CANCEL_GRACE_MS = 5_000;

export interface TurnTarget {
  client: AgentClient;
  sessionId: string;
  protocol: ProtocolVersion;
  /** cwd plus additional directories, for the change tracker. */
  roots: string[];
  /** Child sessions, whose cards a cancel dismisses too. */
  children: () => string[];
}

export interface TurnDeps {
  clock: Clock;
  newId: () => string;
  transcript: Transcript;
  queue: PromptQueue;
  changes?: ChangeTrackerPort;
  target: () => TurnTarget | undefined;
  build: (text: string, attachments: readonly Attachment[], target: TurnTarget) => Promise<BuiltPrompt>;
  publish: (ops: TxOp[]) => void;
  /** Busy, state, outcome or unresponsive changed. */
  changed: () => void;
  dismissCards: (sessionIds: string[]) => void;
}

export interface SendInput {
  text: string;
  attachments?: Attachment[];
}

/** Blocks and an entry that go before the user's message (a handoff). */
export interface Prelude {
  blocks: ContentBlock[];
  entry?: Entry;
}

export type SendResult =
  | { status: "sent"; key: EntryKey; warnings: string[] }
  | { status: "queued"; itemId: string }
  | { status: "rejected"; reason: string };

interface Submission {
  idempotencyKey: string;
  key: EntryKey;
  blocks: ContentBlock[];
  abort: AbortController;
}

const isRpcError = (err: unknown): boolean =>
  typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "number";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function stopNotice(stopReason: StopReason | null | undefined, error?: { message: string }): { level: "info" | "warning" | "error"; text: string } | undefined {
  switch (stopReason) {
    case "cancelled":
      return { level: "info", text: "Stopped." };
    case "refusal":
      return { level: "warning", text: "The agent declined this request." };
    case "max_tokens":
      return { level: "warning", text: "The agent hit its output limit. Send a message to continue." };
    case "max_turn_requests":
      return { level: "warning", text: "The agent hit its request limit for this turn. Send a message to continue." };
    case "error":
      return { level: "error", text: error?.message || "The agent reported an error." };
    default:
      return error ? { level: "error", text: error.message } : undefined;
  }
}

export class TurnRunner {
  state: SessionState = "idle";
  stopReason: StopReason | null = null;
  unresponsive = false;
  /** How the last turn ended, until the user looks at the thread. */
  outcome: "done" | "failed" | undefined;

  /** Local sends between "accepted" and the agent's answer. */
  private inflight = 0;
  private turn: { sessionId: string; fence: Promise<Fence | undefined> } | undefined;
  /** The agent went idle while a send was still unanswered: the turn closes once the last send settles. */
  private finishPending = false;
  private cancelTimer: Disposable | undefined;
  private readonly failed = new Map<EntryKey, Submission & { lost: boolean }>();
  private readonly live = new Set<Submission>();

  constructor(private readonly d: TurnDeps) {}

  get busy(): boolean {
    return this.state !== "idle" || this.inflight > 0;
  }

  /** A failed send that the user may retry; `lost` means the agent may have received it. */
  failure(key: EntryKey): { lost: boolean } | undefined {
    const f = this.failed.get(key);
    return f && { lost: f.lost };
  }

  /* ---------- attach / detach ---------- */

  /** A session was (re)attached with this state snapshot. */
  reset(state: SessionState): void {
    this.state = state;
    this.stopReason = null;
    this.unresponsive = false;
    this.cancelTimer?.dispose();
    this.cancelTimer = undefined;
    // A turn cut short (detach, agent exit) still publishes the changes it made.
    this.finishPending = false;
    if (this.turn) void this.finishTurn();
    for (const s of this.live) s.abort.abort();
    this.d.changed();
  }

  /* ---------- state events ---------- */

  onState(e: Extract<DomainEvent, { t: "state" }>): void {
    const prev = this.state;
    this.state = e.state;
    if (e.state !== "idle") {
      if (this.finishPending) {
        // The agent finished the last turn and started another before our send was answered.
        this.finishPending = false;
        void this.finishTurn();
      }
      if (!this.turn) {
        // Work the agent started on its own (or resumed): track its changes too.
        const t = this.d.target();
        if (t) void this.beginTurn(t);
      }
      if (e.state === "requires_action") this.outcome = undefined;
      this.d.changed();
      return;
    }
    if (prev === "idle") return; // idempotent snapshot, not a new completion
    this.stopReason = e.stopReason ?? null;
    this.cancelTimer?.dispose();
    this.cancelTimer = undefined;
    this.unresponsive = false;
    const notice = stopNotice(e.stopReason, e.error);
    if (notice) this.notice(notice.level, notice.text);
    this.outcome = e.stopReason === "error" || e.error ? "failed" : "done";
    this.d.changed();
    this.finishPending = this.inflight > 0;
    if (!this.finishPending) void this.finishTurn().then(() => this.drain());
  }

  /* ---------- sending ---------- */

  /** Send now when idle; otherwise queue. A handoff prelude is never queued. */
  async send(input: SendInput, prelude?: Prelude): Promise<SendResult> {
    if (this.busy || this.d.queue.next()) {
      if (prelude) return { status: "rejected", reason: "Wait for the agent to finish before switching agents." };
      const { itemId } = this.d.queue.add(input.text, input.attachments ?? []);
      this.drain(); // idle with older items waiting (restored queue): they go first
      return { status: "queued", itemId };
    }
    return this.start(input, prelude);
  }

  /** Send a queued item now. On v2 this steers a running turn; on v1 it moves to the front of the queue. */
  sendNow(itemId: string): boolean {
    const item = this.d.queue.get(itemId);
    const t = this.d.target();
    if (!item || !t) return false;
    if (this.busy && t.protocol !== 2) return this.d.queue.move(itemId, 0);
    void this.start(item, undefined, itemId);
    return true;
  }

  /** Resend a failed message with the same idempotency key. */
  retry(key: EntryKey): boolean {
    const sub = this.failed.get(key);
    const t = this.d.target();
    if (!sub || !t) return false;
    this.failed.delete(key);
    this.d.publish(this.d.transcript.patch(key, { delivery: "sending" }));
    void this.deliver({ ...sub, abort: new AbortController() }, t);
    return true;
  }

  /** Send the next queued prompt if the session is idle. With no session attached (the agent died) it waits for the next bind. */
  drain(): void {
    if (this.busy || !this.d.target()) return;
    const item = this.d.queue.next();
    if (item) void this.start(item, undefined, item.itemId);
  }

  private async start(input: SendInput, prelude?: Prelude, itemId?: string): Promise<SendResult> {
    const t = this.d.target();
    if (!t) return this.reject("No agent session is attached to this thread.", itemId);
    this.inflight++;
    this.d.changed();
    try {
      let built: BuiltPrompt;
      try {
        built = await this.d.build(input.text, input.attachments ?? [], t);
      } catch (err) {
        return this.reject(message(err), itemId);
      }
      if (!built.blocks.length) return this.reject(built.warnings[0] ?? "Nothing to send.", itemId);
      if (itemId) this.d.queue.remove(itemId);
      const idempotencyKey = this.d.newId();
      const key = entryKey("user_message", idempotencyKey);
      const ops: TxOp[] = [];
      if (prelude?.entry) ops.push(...this.d.transcript.upsert(prelude.entry));
      ops.push(
        ...this.d.transcript.upsert({
          key,
          kind: "user_message",
          messageId: idempotencyKey,
          parts: built.parts,
          delivery: "sending",
          ts: this.d.clock.now(),
        }),
      );
      this.d.publish(ops);
      const blocks = [...(prelude?.blocks ?? []), ...built.blocks];
      void this.deliver({ idempotencyKey, key, blocks, abort: new AbortController() }, t);
      return { status: "sent", key, warnings: built.warnings };
    } finally {
      this.inflight--;
      this.afterSend(true);
      this.d.changed();
    }
  }

  /** A send settled: close the turn if the agent went idle meanwhile (or `ok` is false: the send never started one). */
  private afterSend(ok: boolean): void {
    if (this.state !== "idle" || this.inflight > 0) return;
    if (this.finishPending) {
      this.finishPending = false;
      void this.finishTurn().then(() => this.drain());
    } else if (!ok) void this.finishTurn();
  }

  private reject(reason: string, itemId?: string): SendResult {
    if (itemId) this.d.queue.fail(itemId, reason);
    return { status: "rejected", reason };
  }

  private async deliver(sub: Submission, t: TurnTarget): Promise<void> {
    this.inflight++;
    this.live.add(sub);
    this.d.transcript.expectEcho();
    this.d.changed();
    let ok = false;
    try {
      await this.beginTurn(t);
      if (sub.abort.signal.aborted) throw new DOMException("Cancelled before the agent took it.", "AbortError");
      const { messageId } = await t.client.prompt(t.sessionId, sub.blocks, {
        idempotencyKey: sub.idempotencyKey,
        signal: sub.abort.signal,
      });
      this.d.transcript.alias(messageId, sub.key);
      this.d.publish(this.d.transcript.patch(sub.key, { messageId, delivery: "inserted" }));
      ok = true;
    } catch (err) {
      const cancelled = sub.abort.signal.aborted;
      const lost = !cancelled && !isRpcError(err);
      this.failed.set(sub.key, { ...sub, lost });
      this.d.publish(this.d.transcript.patch(sub.key, { delivery: "failed" }));
      this.notice(
        "error",
        cancelled
          ? "Cancelled before the agent took the message."
          : lost
            ? "No answer from the agent: it may or may not have received this message. Check before sending it again."
            : `The agent did not take the message: ${message(err)}`,
      );
      this.outcome = "failed";
    } finally {
      this.live.delete(sub);
      this.d.publish(this.d.transcript.settleEcho());
      this.inflight--;
      this.afterSend(ok);
      this.d.changed();
    }
  }

  /* ---------- turns and change tracking ---------- */

  private beginTurn(t: TurnTarget): Promise<Fence | undefined> {
    if (!this.turn) {
      const fence = this.d.changes ? this.d.changes.begin(t.sessionId, t.roots).catch(() => undefined) : Promise.resolve(undefined);
      this.turn = { sessionId: t.sessionId, fence };
    }
    return this.turn.fence;
  }

  private async finishTurn(): Promise<void> {
    const turn = this.turn;
    this.turn = undefined;
    if (!turn || !this.d.changes) return;
    const fence = await turn.fence;
    if (!fence) return;
    const files = await this.d.changes.finish(turn.sessionId, fence.turnId).catch(() => []);
    if (!files.length) return;
    this.d.publish(
      this.d.transcript.upsert({ key: entryKey("changes", fence.turnId), kind: "changes", turnId: fence.turnId, files, ts: this.d.clock.now() }),
    );
  }

  /* ---------- cancel ---------- */

  cancel(): void {
    const t = this.d.target();
    if (!t || !this.busy) return;
    for (const s of this.live) s.abort.abort();
    if (this.state !== "idle") t.client.cancel(t.sessionId);
    this.d.dismissCards([t.sessionId, ...t.children()]);
    this.d.publish(this.d.transcript.cancelOpenTools());
    if (this.state === "idle") return;
    this.cancelTimer?.dispose();
    this.cancelTimer = this.d.clock.setTimeout(() => {
      this.cancelTimer = undefined;
      if (this.state === "idle") return;
      this.unresponsive = true;
      this.d.changed();
    }, CANCEL_GRACE_MS);
  }

  dispose(): void {
    this.cancelTimer?.dispose();
    for (const s of this.live) s.abort.abort();
  }

  private notice(level: "info" | "warning" | "error", text: string): void {
    this.d.publish(
      this.d.transcript.upsert({ key: entryKey("notice", this.d.newId()), kind: "notice", level, text, ts: this.d.clock.now() }),
    );
  }
}
