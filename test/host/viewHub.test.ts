import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { Entry, HostMsg, Part, TxOp } from "../../src/protocol";
import { initialGlobalState, noThreadState } from "../../src/host/hostState";
import { FRAME_MS, ViewHub, type HubSource, type ViewHandler } from "../../src/host/viewHub";
import { FakeClock } from "../helpers/fakeClock";

/* ---------- a transcript source and a view that both apply ops ---------- */

const message = (key: string, text: string): Entry => ({
  key,
  ts: 0,
  kind: "agent_message",
  messageId: key,
  parts: [{ type: "text", text }],
});

function applyOps(entries: Entry[], ops: readonly TxOp[]): Entry[] {
  const out = [...entries];
  for (const op of ops) {
    const i = op.op === "upsert" ? out.findIndex((e) => e.key === op.entry.key) : out.findIndex((e) => e.key === op.key);
    if (op.op === "upsert") {
      if (i >= 0) out[i] = op.entry;
      else out.push(op.entry);
    } else if (op.op === "append" && i >= 0) {
      const e = out[i] as Entry & { parts: Part[] };
      const parts = [...e.parts];
      const p = parts[op.part];
      parts[op.part] = { type: "text", text: (p && p.type === "text" ? p.text : "") + op.text };
      out[i] = { ...e, parts } as Entry;
    }
  }
  return out;
}

/** The engine side: owns transcripts, hands every op to the hub. */
class Source implements HubSource {
  readonly threads = new Map<string, Entry[]>();
  constructor(private hub?: ViewHub) {}
  connect(hub: ViewHub) {
    this.hub = hub;
  }
  emit(threadId: string, ops: TxOp[]) {
    this.threads.set(threadId, applyOps(this.threads.get(threadId) ?? [], ops));
    this.hub!.ops(threadId, ops);
  }
  state(_threadId: string | undefined) {
    return { ...initialGlobalState(), ...noThreadState() };
  }
  tail(threadId: string) {
    return { entries: this.threads.get(threadId) ?? [], hasMore: false };
  }
}

/** A webview: records what it got and folds the transcript the way a client must. */
class View {
  readonly got: HostMsg[] = [];
  thread: string | undefined;
  entries: Entry[] = [];
  rev = -1;
  gaps = 0;
  post = async (m: HostMsg) => {
    this.got.push(m);
    const msg = m as HostMsg;
    if (msg.type === "init") {
      [this.thread, this.entries, this.rev] = [msg.tx?.threadId, msg.tx?.entries ?? [], msg.tx?.rev ?? -1];
    }
    if (msg.type === "tx.reset") [this.thread, this.entries, this.rev] = [msg.threadId, msg.entries, msg.rev];
    if (msg.type === "tx.ops") {
      if (msg.threadId !== this.thread) return true;
      if (msg.rev !== this.rev + 1) this.gaps++;
      this.rev = msg.rev;
      this.entries = applyOps(this.entries, msg.ops);
    }
    return true;
  };
  of<T extends HostMsg["type"]>(type: T) {
    return this.got.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type);
  }
}

function setup(handler: ViewHandler = () => undefined) {
  const clock = new FakeClock();
  const source = new Source();
  const log = { warn: vi.fn() };
  const hub = new ViewHub(source, handler, clock, log);
  source.connect(hub);
  return { clock, source, hub, log };
}

const append = (key: string, text: string): TxOp => ({ op: "append", key, part: 0, text });

describe("ViewHub", () => {
  it("sends nothing before hello, then one init to the view that said it", async () => {
    const { hub, source, clock } = setup();
    const a = new View();
    const b = new View();
    const va = hub.add(a, { kind: "sidebar", threadId: "t1" });
    hub.add(b, { kind: "panel", threadId: "t1" });
    source.emit("t1", [{ op: "upsert", entry: message("m1", "hi") }]);
    hub.patch("prefs", { values: {}, showCost: true });
    clock.advance(FRAME_MS);
    expect(a.got).toEqual([]);

    await hub.receive(va, { type: "hello", protocol: 2, viewId: va });
    expect(b.got).toEqual([]);
    expect(a.got).toHaveLength(1);
    expect(a.got[0]).toMatchObject({ type: "init", viewId: va, seq: 1, tx: { threadId: "t1", rev: 1 } });
    expect(a.entries).toEqual([message("m1", "hi")]);
  });

  it("batches ops once per frame per thread, merging streamed appends", async () => {
    const { hub, source, clock } = setup();
    const one = new View();
    const other = new View();
    const v1 = hub.add(one, { kind: "sidebar", threadId: "t1" });
    const v2 = hub.add(other, { kind: "panel", threadId: "t2" });
    await hub.receive(v1, { type: "hello", protocol: 2, viewId: v1 });
    await hub.receive(v2, { type: "hello", protocol: 2, viewId: v2 });
    source.emit("t1", [{ op: "upsert", entry: message("m1", "") }]);
    for (const ch of "streaming") source.emit("t1", [append("m1", ch)]);
    expect(one.of("tx.ops")).toEqual([]);

    clock.advance(FRAME_MS);
    const [batch] = one.of("tx.ops");
    expect(batch.ops).toEqual([{ op: "upsert", entry: message("m1", "") }, append("m1", "streaming")]);
    expect(other.of("tx.ops")).toEqual([]);
    source.emit("t1", [append("m1", "!")]);
    clock.advance(FRAME_MS);
    expect(one.of("tx.ops").map((m) => m.rev)).toEqual([1, 2]);
    expect(one.entries).toEqual(source.tail("t1").entries);
  });

  it("delivers every op exactly once to every view, whenever it joins, switches or leaves its thread", async () => {
    type Step =
      | { k: "emit"; thread: number; fresh: boolean; text: string }
      | { k: "frame" }
      | { k: "join"; view: number }
      | { k: "bind"; view: number; thread: number }
      | { k: "resync"; view: number };
    const step: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ k: fc.constant("emit" as const), thread: fc.nat(1), fresh: fc.boolean(), text: fc.string({ maxLength: 3 }) }),
      fc.constant({ k: "frame" as const }),
      fc.record({ k: fc.constant("join" as const), view: fc.nat(2) }),
      // thread 2 is no thread: the sidebar after "new chat".
      fc.record({ k: fc.constant("bind" as const), view: fc.nat(2), thread: fc.nat(2) }),
      fc.record({ k: fc.constant("resync" as const), view: fc.nat(2) }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        const { hub, source, clock } = setup();
        const views = [0, 1, 2].map(() => new View());
        const ids = views.map((v, i) => hub.add(v, { kind: "panel", threadId: `t${i % 2}` }));
        let n = 0;
        for (const s of steps) {
          if (s.k === "emit") {
            const t = `t${s.thread}`;
            const keys = (source.threads.get(t) ?? []).map((e) => e.key);
            if (s.fresh || !keys.length) source.emit(t, [{ op: "upsert", entry: message(`m${++n}`, s.text) }]);
            else source.emit(t, [append(keys[keys.length - 1], s.text)]);
          } else if (s.k === "frame") clock.advance(FRAME_MS);
          else if (s.k === "join") await hub.receive(ids[s.view], { type: "hello", protocol: 2, viewId: ids[s.view] });
          else if (s.k === "bind") hub.bind(ids[s.view], s.thread < 2 ? `t${s.thread}` : undefined);
          else {
            const t = hub.list()[s.view].threadId;
            if (t) await hub.receive(ids[s.view], { type: "tx.resync", threadId: t, fromRev: views[s.view].rev });
          }
        }
        clock.advance(FRAME_MS);
        hub.list().forEach((info, i) => {
          if (!info.joined) return expect(views[i].got).toEqual([]);
          expect(views[i].gaps).toBe(0);
          expect(views[i].thread).toBe(info.threadId);
          expect(views[i].entries).toEqual(info.threadId ? source.tail(info.threadId).entries : []);
          const seqs = views[i].got.flatMap((m) => ("seq" in m ? [m.seq] : []));
          expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
          expect(new Set(seqs).size).toBe(seqs.length);
        });
      }),
      { numRuns: 200 },
    );
  });

  it("sends thread slices only to views on that thread, coalesced per frame", async () => {
    const { hub, clock } = setup();
    const a = new View();
    const b = new View();
    const va = hub.add(a, { kind: "sidebar", threadId: "t1" });
    const vb = hub.add(b, { kind: "panel", threadId: "t2" });
    await hub.receive(va, { type: "hello", protocol: 2, viewId: va });
    await hub.receive(vb, { type: "hello", protocol: 2, viewId: vb });
    hub.patch("queue", [], "t1");
    hub.patch("queue", [{ itemId: "q", text: "next", attachments: [], createdAt: 0, state: "queued" }], "t1");
    hub.patch("activity", []);
    clock.advance(FRAME_MS);
    expect(a.of("state.patch").map((m) => [m.slice, m.seq])).toEqual([
      ["queue", 2],
      ["activity", 3],
    ]);
    expect(a.of("state.patch")[0].value).toHaveLength(1);
    expect(b.of("state.patch").map((m) => m.slice)).toEqual(["activity"]);
  });

  it("holds slice patches for a hidden view and sends only the latest of each when it is shown", async () => {
    const { hub, source, clock } = setup();
    const shown = new View();
    const hidden = new View();
    const vs = hub.add(shown, { kind: "sidebar", threadId: "t1" });
    const vh = hub.add(hidden, { kind: "panel", threadId: "t1" });
    await hub.receive(vs, { type: "hello", protocol: 2, viewId: vs });
    await hub.receive(vh, { type: "hello", protocol: 2, viewId: vh });
    hub.setVisible(vh, false);
    for (let i = 0; i < 3; i++) {
      hub.patch("prefs", { values: { n: i }, showCost: false });
      hub.patch("queue", [], "t1");
      source.emit("t1", [{ op: "upsert", entry: message(`m${i}`, "") }]);
      clock.advance(FRAME_MS);
    }
    expect(shown.of("state.patch")).toHaveLength(6);
    // The transcript keeps flowing (its revs must not gap); the slices wait.
    expect(hidden.of("tx.ops")).toHaveLength(3);
    expect(hidden.of("state.patch")).toEqual([]);

    hub.setVisible(vh, true);
    clock.advance(FRAME_MS);
    expect(hidden.of("state.patch").map((m) => [m.slice, m.value])).toEqual([
      ["prefs", { values: { n: 2 }, showCost: false }],
      ["queue", []],
    ]);
    const seqs = hidden.got.flatMap((m) => ("seq" in m ? [m.seq] : []));
    expect(seqs).toEqual([1, 2, 3]);
  });

  it("a hidden view moved to another thread never gets the old thread's held slices", async () => {
    const { hub, clock } = setup();
    const v = new View();
    const id = hub.add(v, { kind: "sidebar", threadId: "t1" });
    await hub.receive(id, { type: "hello", protocol: 2, viewId: id });
    hub.setVisible(id, false);
    hub.patch("queue", [{ itemId: "old", text: "t1 item", attachments: [], createdAt: 0, state: "queued" }], "t1");
    hub.patch("activity", []);
    clock.advance(FRAME_MS);
    hub.bind(id, "t2");
    hub.setVisible(id, true);
    clock.advance(FRAME_MS);
    const queues = v.of("state.patch").filter((m) => m.slice === "queue");
    expect(queues.map((m) => m.value)).toEqual([[]]);
    expect(v.of("state.patch").map((m) => m.slice)).toContain("activity");
  });

  it("tracks visibility per view", () => {
    const { hub } = setup();
    const changed = vi.fn();
    hub.onDidChangeVisibility(changed);
    const side = hub.add(new View(), { kind: "sidebar", threadId: "t1", visible: false });
    const panel = hub.add(new View(), { kind: "panel", threadId: "t2" });
    expect(hub.isThreadVisible("t1")).toBe(false);
    expect(hub.isThreadVisible("t2")).toBe(true);
    hub.setVisible(panel, false);
    expect(hub.anyVisible()).toBe(false);
    hub.setVisible(side, true);
    expect(hub.isThreadVisible("t1")).toBe(true);
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it("answers every request exactly once and survives handler failures", async () => {
    const handler: ViewHandler = (msg) => {
      if (msg.type === "queue.remove") throw new Error("no such item");
      return msg.type === "queue.add" ? { itemId: "q1" } : undefined;
    };
    const { hub, log } = setup(handler);
    const v = new View();
    const id = hub.add(v, { kind: "sidebar", threadId: "t1" });
    await hub.receive(id, { type: "queue.add", threadId: "t1", text: "x", requestId: "r1" });
    await hub.receive(id, { type: "queue.remove", threadId: "t1", itemId: "zz", requestId: "r2" });
    await hub.receive(id, { type: "queue.remove", threadId: "t1", itemId: "zz" });
    expect(v.of("result")).toEqual([
      { type: "result", requestId: "r1", ok: true, data: { itemId: "q1" } },
      { type: "result", requestId: "r2", ok: false, error: "no such item" },
    ]);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it("drops a view whose webview is gone", async () => {
    const { hub, source, clock } = setup();
    const dead = { post: () => Promise.reject(new Error("disposed")) };
    const id = hub.add(dead, { kind: "panel", threadId: "t1" });
    await hub.receive(id, { type: "hello", protocol: 2, viewId: id });
    await Promise.resolve();
    expect(hub.list()).toEqual([]);
    source.emit("t1", [{ op: "upsert", entry: message("m", "") }]);
    clock.advance(FRAME_MS);
  });
});
