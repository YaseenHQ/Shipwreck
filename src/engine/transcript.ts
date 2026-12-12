/**
 * Transcript reducer: DomainEvent -> TxOp[].
 *
 * One Transcript per thread. Entries are keyed `${kind}:${id}` (child-session
 * entries `${kind}@${childSessionId}:${id}`), because ACP ids are unique per
 * kind only. Every change is expressed as a TxOp and committed through the
 * same `applyOp` the webview and the journal use, so replaying the emitted
 * ops on an empty list always yields this reducer's state.
 *
 * Cost is O(1) per event: a Map from key to index, no scans of the history.
 * Published entries are never mutated; each op replaces the entry object.
 */

import type {
  BackgroundItem,
  ContentBlock,
  DiffContent,
  DomainEvent,
  Entry,
  EntryKey,
  EntryKind,
  MsgKind,
  Part,
  ToolCallFields,
  ToolContent,
  ToolContentView,
  ToolStatus,
  TxOp,
} from "../protocol";

/* ================= keys ================= */

const MESSAGE_KIND = { user: "user_message", agent: "agent_message", thought: "agent_thought" } as const satisfies Record<
  MsgKind,
  EntryKind
>;

/** `${kind}:${id}`, or `${kind}@${child}:${id}` for an entry from a child session. Kinds contain neither `@` nor `:`. */
export function entryKey(kind: EntryKind, id: string, child?: string): EntryKey {
  return child ? `${kind}@${child}:${id}` : `${kind}:${id}`;
}

/* ================= ops ================= */

type EntryOf<K extends EntryKind> = Extract<Entry, { kind: K }>;
type WithParts = Extract<Entry, { parts: Part[] }>;

function hasParts(e: Entry): e is WithParts {
  return "parts" in e;
}

/** Applies one op to `list`/`index` in place. Ops for unknown keys are ignored. */
function applyOp(list: Entry[], index: Map<EntryKey, number>, op: TxOp): void {
  if (op.op === "upsert") {
    const i = index.get(op.entry.key);
    if (i === undefined) {
      index.set(op.entry.key, list.length);
      list.push(op.entry);
    } else {
      list[i] = op.entry;
    }
    return;
  }
  const i = index.get(op.key);
  if (i === undefined) return;
  const e = list[i];
  switch (op.op) {
    case "append": {
      if (!hasParts(e)) return;
      const parts = e.parts.slice();
      const at = parts[op.part];
      if (op.part === parts.length) parts.push({ type: "text", text: op.text });
      else if (at?.type === "text") parts[op.part] = { type: "text", text: at.text + op.text };
      else return;
      list[i] = { ...e, parts };
      return;
    }
    case "push": {
      if (op.field === "parts" && hasParts(e)) list[i] = { ...e, parts: [...e.parts, op.item] };
      else if (op.field === "content" && e.kind === "tool_call") list[i] = { ...e, content: [...e.content, op.item] };
      return;
    }
    case "patch":
      list[i] = { ...e, ...op.fields, kind: e.kind, key: e.key } as Entry;
      return;
    case "remove":
      list.splice(i, 1);
      index.delete(op.key);
      for (let j = i; j < list.length; j++) index.set(list[j].key, j);
      return;
  }
}

/** Applies `ops` to a copy of `entries`: what a view or the journal does with a `tx.ops` batch. */
export function applyTxOps(entries: readonly Entry[], ops: readonly TxOp[]): Entry[] {
  const list = entries.slice();
  const index = new Map(list.map((e, i) => [e.key, i]));
  for (const op of ops) applyOp(list, index, op);
  return list;
}

/* ================= tool content ================= */

/** Line counts from a git patch, or a multiset line diff of v1 full texts. Exact stats come from ChangeTrackerPort.ingestDiff. */
export function quickDiffStats(diff: DiffContent): { add: number; del: number } {
  if (diff.patch?.text) {
    let add = 0;
    let del = 0;
    for (const line of diff.patch.text.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) add++;
      else if (line.startsWith("-") && !line.startsWith("--- ")) del++;
    }
    return { add, del };
  }
  if (diff.v1Text) {
    const lines = (s: string | null) => (s ? s.split("\n") : []);
    const pool = new Map<string, number>();
    for (const l of lines(diff.v1Text.oldText)) pool.set(l, (pool.get(l) ?? 0) + 1);
    let add = 0;
    for (const l of lines(diff.v1Text.newText)) {
      const n = pool.get(l) ?? 0;
      if (n > 0) pool.set(l, n - 1);
      else add++;
    }
    let del = 0;
    for (const n of pool.values()) del += n;
    return { add, del };
  }
  return { add: 0, del: 0 };
}

function toView(c: ToolContent): ToolContentView {
  switch (c.type) {
    case "content":
      return { type: "content", part: c.content };
    case "diff":
      return { type: "diff", changes: c.changes, stats: quickDiffStats(c) };
    case "terminal":
    case "session":
    case "unsupported":
      return c;
  }
}

const FINISHED: ReadonlySet<ToolStatus> = new Set(["completed", "failed", "cancelled"]);

/* ================= reducer ================= */

/** A diff the reducer placed at `content[index]` of a tool entry; its body goes to ChangeTrackerPort.ingestDiff. */
export interface DiffSighting {
  key: EntryKey;
  index: number;
  /** The view object placed in the entry, to detect that it was replaced before ingest finished. */
  view: ToolContentView;
  diff: DiffContent;
  sessionId: string;
}

export interface TranscriptOptions {
  now: () => number;
  /** Stored entries, oldest first: the reducer resumes with their keys and positions. */
  entries?: readonly Entry[];
  /** Called for each structured diff the reducer places in a tool entry. */
  onDiff?: (d: DiffSighting) => void;
}

export class Transcript {
  private readonly list: Entry[];
  private readonly index = new Map<EntryKey, number>();
  /** Agent messageId -> key of the local user entry it echoes. */
  private readonly aliases = new Map<string, EntryKey>();
  /** Tool entries not yet finished, for the cancel ladder. */
  private readonly openTools = new Set<EntryKey>();
  /** Tool keys in the last reported background list, per source ("" for the thread's own session, else the child id). */
  private readonly background = new Map<string, Set<EntryKey>>();
  /** Local prompts whose messageId is not known yet; user-message events wait while any is pending. */
  private pendingEcho = 0;
  private readonly echoBuffer: { e: DomainEvent; from?: string }[] = [];
  /**
   * Replay into a transcript that already had entries: only known keys are
   * updated, and streamed pieces (chunks, pushed tool content) for them are
   * dropped, since the stored entry already holds them (no duplicates).
   */
  private replay: "fresh" | "merge" | undefined;
  private readonly now: () => number;
  private readonly onDiff?: (d: DiffSighting) => void;
  /** The newest user message: streamed agent messages before it belong to earlier turns. */
  private turnStart: EntryKey | undefined;

  constructor(o: TranscriptOptions) {
    this.now = o.now;
    this.onDiff = o.onDiff;
    this.list = (o.entries ?? []).slice();
    this.list.forEach((e, i) => {
      this.index.set(e.key, i);
      this.track(e);
      if (e.kind === "tool_call" && e.background) this.backgroundOf(e.sessionId).add(e.key);
      if (e.kind === "user_message" && e.key !== entryKey("user_message", e.messageId, e.sessionId)) {
        this.aliases.set(e.messageId, e.key);
      }
      if (e.kind === "user_message" && !e.sessionId) this.turnStart = e.key;
    });
  }

  get entries(): readonly Entry[] {
    return this.list;
  }

  get size(): number {
    return this.list.length;
  }

  get(key: EntryKey): Entry | undefined {
    const i = this.index.get(key);
    return i === undefined ? undefined : this.list[i];
  }

  /* ---------- local changes ---------- */

  /** Insert at the end, or replace in place keeping the first position. */
  upsert(entry: Entry): TxOp[] {
    const prev = this.get(entry.key);
    return this.commit([{ op: "upsert", entry: prev ? ({ ...entry, ts: prev.ts } as Entry) : entry }]);
  }

  patch(key: EntryKey, fields: Partial<Entry>): TxOp[] {
    return this.index.has(key) ? this.commit([{ op: "patch", key, fields }]) : [];
  }

  remove(key: EntryKey): TxOp[] {
    return this.index.has(key) ? this.commit([{ op: "remove", key }]) : [];
  }

  /* ---------- local prompts and their echo ---------- */

  /** A local prompt is on its way; the agent's echo of it must not become a second entry. */
  expectEcho(): void {
    this.pendingEcho++;
  }

  /** The prompt was inserted as `messageId`: its echo belongs to `key` (whose content stays local). */
  alias(messageId: string, key: EntryKey): void {
    this.aliases.set(messageId, key);
  }

  /** A pending prompt settled. Once none is pending, held user messages that were not echoes are applied. */
  settleEcho(): TxOp[] {
    this.pendingEcho = Math.max(0, this.pendingEcho - 1);
    if (this.pendingEcho > 0 || !this.echoBuffer.length) return [];
    const held = this.echoBuffer.splice(0);
    return held.flatMap(({ e, from }) => this.apply(e, from));
  }

  /* ---------- replay ---------- */

  beginReplay(): void {
    this.replay = this.list.length ? "merge" : "fresh";
  }

  endReplay(): void {
    this.replay = undefined;
  }

  /* ---------- cancel ladder ---------- */

  /** Marks unfinished foreground tool calls cancelled locally; background ones keep running. */
  cancelOpenTools(): TxOp[] {
    const ops: TxOp[] = [];
    for (const key of [...this.openTools]) {
      const e = this.get(key);
      if (e?.kind !== "tool_call" || e.background) continue;
      ops.push(...this.commit([{ op: "patch", key, fields: { status: "cancelled", canCancel: false } }]));
    }
    return ops;
  }

  /* ---------- events ---------- */

  /**
   * Reduce one event. `from` is the child session id when the event came
   * from a subagent; its entries are tagged and keyed apart from the parent's.
   */
  apply(e: DomainEvent, from?: string): TxOp[] {
    switch (e.t) {
      case "message.chunk":
      case "message.upsert": {
        if (e.kind === "user") {
          const local = this.aliases.get(e.messageId);
          if (local) return [];
          if (this.pendingEcho > 0) {
            this.echoBuffer.push({ e, from });
            return [];
          }
        }
        const base = entryKey(MESSAGE_KIND[e.kind], e.messageId, from);
        if (e.t === "message.chunk") {
          const key = e.kind === "user" ? base : this.turnScoped(base);
          return this.chunk(key, e.block, () => this.message(key, e.kind, e.messageId, from));
        }
        const key = base;
        return this.setParts(key, e.content, () => this.message(key, e.kind, e.messageId, from));
      }
      case "session.message": {
        const key = entryKey("session_message", e.messageId, from);
        const make = (): Entry => ({
          key,
          kind: "session_message",
          messageId: e.messageId,
          from: e.from ?? "",
          to: e.to ?? "",
          parts: [],
          ts: this.now(),
          ...(from ? { sessionId: from } : {}),
        });
        const existed = this.index.has(key);
        const ops = this.setParts(key, e.content, make);
        const fields: Partial<EntryOf<"session_message">> = {};
        if (e.from !== undefined) fields.from = e.from ?? "";
        if (e.to !== undefined) fields.to = e.to ?? "";
        return existed && Object.keys(fields).length ? [...ops, ...this.patch(key, fields)] : ops;
      }
      case "session.chunk": {
        const key = entryKey("session_message", e.messageId, from);
        return this.chunk(key, e.block, () => ({
          key,
          kind: "session_message",
          messageId: e.messageId,
          from: "",
          to: "",
          parts: [],
          ts: this.now(),
          ...(from ? { sessionId: from } : {}),
        }));
      }
      case "tool.upsert":
        return this.tool(e.toolCallId, e.patch, e.sessionId, from);
      case "tool.content": {
        const key = entryKey("tool_call", e.toolCallId, from);
        const prev = this.get(key);
        if (!prev) return this.tool(e.toolCallId, { content: [e.item] }, e.sessionId, from);
        if (prev.kind !== "tool_call" || this.replay === "merge") return [];
        const view = toView(e.item);
        const ops = this.commit([{ op: "push", key, field: "content", item: view }]);
        if (e.item.type === "diff") this.onDiff?.({ key, index: prev.content.length, view, diff: e.item, sessionId: e.sessionId });
        return ops;
      }
      case "state":
        return e.background ? this.markBackground(e.background, from) : [];
      case "plan.upsert": {
        const key = entryKey("plan", e.planId, from);
        if (this.skipNew(key)) return [];
        return this.upsert({ key, kind: "plan", planId: e.planId, body: e.body, ts: this.now(), ...(from ? { sessionId: from } : {}) });
      }
      case "plan.remove":
        return this.remove(entryKey("plan", e.planId, from));
      case "subagent": {
        const key = entryKey("subagent", e.childSessionId, from);
        const p = e.patch;
        const prev = this.get(key);
        if (prev?.kind === "subagent") {
          const fields: Partial<EntryOf<"subagent">> = {};
          if (p.title !== undefined) fields.title = p.title ?? undefined;
          if (p.description !== undefined) fields.description = p.description ?? undefined;
          if (p.state !== undefined) fields.state = p.state ?? "unknown";
          if (p.stopReason !== undefined) fields.stopReason = p.stopReason ?? undefined;
          if (p.canCancel !== undefined) fields.canCancel = !!p.canCancel;
          return this.patch(key, fields);
        }
        if (this.skipNew(key)) return [];
        return this.upsert({
          key,
          kind: "subagent",
          childSessionId: e.childSessionId,
          ...(p.title ? { title: p.title } : {}),
          ...(p.description ? { description: p.description } : {}),
          state: p.state ?? "unknown",
          ...(p.stopReason ? { stopReason: p.stopReason } : {}),
          canCancel: !!p.canCancel,
          ts: this.now(),
          ...(from ? { sessionId: from } : {}),
        });
      }
      case "notice": {
        const key = entryKey("notice", e.id, from);
        if (this.skipNew(key)) return [];
        return this.upsert({
          key,
          kind: "notice",
          level: e.level,
          text: e.text,
          ...(e.description ? { description: e.description } : {}),
          ts: this.now(),
          ...(from ? { sessionId: from } : {}),
        });
      }
      case "compaction": {
        const key = entryKey("compaction", e.compactionId, from);
        const p = e.patch;
        const prev = this.get(key);
        if (prev?.kind === "compaction") {
          const fields: Partial<EntryOf<"compaction">> = {};
          if (p.status !== undefined) fields.status = p.status ?? "in_progress";
          if (p.summary !== undefined) fields.summary = p.summary ?? undefined;
          if (p.error !== undefined) fields.error = p.error ?? undefined;
          return this.patch(key, fields);
        }
        if (this.skipNew(key)) return [];
        return this.upsert({
          key,
          kind: "compaction",
          compactionId: e.compactionId,
          status: p.status ?? "in_progress",
          ...(p.summary ? { summary: p.summary } : {}),
          ...(p.error ? { error: p.error } : {}),
          ts: this.now(),
          ...(from ? { sessionId: from } : {}),
        });
      }
      case "compaction.chunk": {
        const key = entryKey("compaction", e.compactionId, from);
        const prev = this.get(key);
        if (prev?.kind !== "compaction") {
          if (prev || this.skipNew(key)) return [];
          return this.upsert({
            key,
            kind: "compaction",
            compactionId: e.compactionId,
            status: "in_progress",
            summary: [e.block],
            ts: this.now(),
            ...(from ? { sessionId: from } : {}),
          });
        }
        if (this.replay === "merge") return [];
        return this.patch(key, { summary: joinBlock(prev.summary ?? [], e.block) });
      }
      case "terminal.update":
      case "terminal.chunk":
      case "config":
      case "commands":
      case "usage":
      case "info":
      case "replay.complete":
      case "elicitation.complete":
        return [];
    }
  }

  /* ---------- internals ---------- */

  /**
   * Agents may reuse a message id in every turn (one says "a1" each time).
   * A chunk for an id whose entry sits before the newest user message starts
   * a new entry (`key~2`, `key~3`, ...) instead of growing the old turn's bubble.
   */
  private turnScoped(base: EntryKey): EntryKey {
    const start = this.turnStart === undefined ? undefined : this.index.get(this.turnStart);
    if (start === undefined) return base;
    for (let n = 1; ; n++) {
      const key: EntryKey = n === 1 ? base : `${base}~${n}`;
      const at = this.index.get(key);
      if (at === undefined || at > start) return key;
    }
  }

  private commit(ops: TxOp[]): TxOp[] {
    for (const op of ops) {
      const isNew = op.op === "upsert" && !this.index.has(op.entry.key);
      applyOp(this.list, this.index, op);
      if (isNew && op.entry.kind === "user_message" && !op.entry.sessionId) this.turnStart = op.entry.key;
      if (op.op === "remove") this.openTools.delete(op.key);
      else {
        const e = this.get(op.op === "upsert" ? op.entry.key : op.key);
        if (e) this.track(e);
      }
    }
    return ops;
  }

  private track(e: Entry): void {
    if (e.kind !== "tool_call") return;
    if (FINISHED.has(e.status)) this.openTools.delete(e.key);
    else this.openTools.add(e.key);
  }

  /** During a merging replay, events that would create an entry are dropped. */
  private skipNew(key: EntryKey): boolean {
    return this.replay === "merge" && !this.index.has(key);
  }

  private message(key: EntryKey, kind: MsgKind, messageId: string, from?: string): Entry {
    return { key, kind: MESSAGE_KIND[kind], messageId, parts: [], ts: this.now(), ...(from ? { sessionId: from } : {}) };
  }

  private chunk(key: EntryKey, block: ContentBlock, make: () => Entry): TxOp[] {
    const prev = this.get(key);
    if (!prev) {
      if (this.skipNew(key)) return [];
      const fresh = make();
      return this.commit([{ op: "upsert", entry: { ...fresh, parts: [block] } as Entry }]);
    }
    if (!hasParts(prev) || this.replay === "merge") return [];
    if (block.type === "text") {
      const last = prev.parts.length - 1;
      const part = prev.parts[last]?.type === "text" ? last : prev.parts.length;
      return this.commit([{ op: "append", key, part, text: block.text }]);
    }
    return this.commit([{ op: "push", key, field: "parts", item: block }]);
  }

  /** Upsert semantics: undefined leaves parts unchanged, null or [] clears, an array replaces. */
  private setParts(key: EntryKey, content: ContentBlock[] | null | undefined, make: () => Entry): TxOp[] {
    const prev = this.get(key);
    if (prev) return content === undefined ? [] : this.patch(key, { parts: content ?? [] });
    if (this.skipNew(key)) return [];
    return this.commit([{ op: "upsert", entry: { ...make(), parts: content ?? [] } as Entry }]);
  }

  private tool(
    toolCallId: string,
    p: { [K in keyof ToolCallFields]?: ToolCallFields[K] | null },
    sessionId: string,
    from?: string,
  ): TxOp[] {
    const key = entryKey("tool_call", toolCallId, from);
    const prev = this.get(key);
    if (prev && prev.kind !== "tool_call") return [];
    if (!prev && this.skipNew(key)) return [];
    const fields: Partial<EntryOf<"tool_call">> = {};
    if (p.name !== undefined) fields.name = p.name ?? undefined;
    if (p.title !== undefined) fields.title = p.title ?? "";
    if (p.kind !== undefined) fields.toolKind = p.kind ?? undefined;
    if (p.status !== undefined) fields.status = p.status ?? "pending";
    if (p.locations !== undefined) fields.locations = p.locations ?? undefined;
    if (p.rawInput !== undefined) fields.rawInput = p.rawInput ?? undefined;
    if (p.rawOutput !== undefined) fields.rawOutput = p.rawOutput ?? undefined;
    if (p.canCancel !== undefined) fields.canCancel = !!p.canCancel;
    if (p.content !== undefined) fields.content = (p.content ?? []).map(toView);
    const ops = prev
      ? this.commit([{ op: "patch", key, fields }])
      : this.commit([
          {
            op: "upsert",
            entry: {
              key,
              kind: "tool_call",
              toolCallId,
              title: "",
              status: "pending",
              content: [],
              canCancel: false,
              ...(this.backgroundOf(from).has(key) ? { background: true } : {}),
              ...fields,
              ts: this.now(),
              ...(from ? { sessionId: from } : {}),
            },
          },
        ]);
    if (fields.content && p.content) {
      p.content.forEach((c, index) => {
        if (c.type === "diff") this.onDiff?.({ key, index, view: fields.content![index], diff: c, sessionId });
      });
    }
    return ops;
  }

  private markBackground(items: BackgroundItem[], from?: string): TxOp[] {
    const next = new Set<EntryKey>();
    for (const b of items) if (b.type === "tool_call") next.add(entryKey("tool_call", b.toolCallId, from));
    const ops: TxOp[] = [];
    for (const key of next) {
      const e = this.get(key);
      if (e?.kind === "tool_call" && !e.background) ops.push(...this.commit([{ op: "patch", key, fields: { background: true } }]));
    }
    for (const key of this.backgroundOf(from)) {
      if (next.has(key)) continue;
      const e = this.get(key);
      if (e?.kind === "tool_call" && e.background) ops.push(...this.commit([{ op: "patch", key, fields: { background: false } }]));
    }
    this.background.set(from ?? "", next);
    return ops;
  }

  private backgroundOf(source: string | undefined): Set<EntryKey> {
    let set = this.background.get(source ?? "");
    if (!set) this.background.set(source ?? "", (set = new Set()));
    return set;
  }
}

/** Appends a block to a part list, joining adjacent text without a separator. */
function joinBlock(parts: Part[], block: ContentBlock): Part[] {
  const last = parts[parts.length - 1];
  if (block.type === "text" && last?.type === "text") return [...parts.slice(0, -1), { type: "text", text: last.text + block.text }];
  return [...parts, block];
}
