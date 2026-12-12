import * as fc from "fast-check";
import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import type { Entry, TxOp } from "../../src/protocol";
import { JournalThreadStore } from "../../src/threads/journalStore";
import { ThreadStore } from "../../src/threads/store";
import type { ChatEntry, ThreadMeta } from "../../src/types";
import { FakeClock } from "../helpers/fakeClock";
import { tempDir } from "./repo";

const msg = (id: string, text: string): Entry => ({ key: `agent_message:${id}`, kind: "agent_message", messageId: id, ts: 1, parts: [{ type: "text", text }] });
const meta = (id: string): ThreadMeta => ({ id, title: id, createdAt: 1, updatedAt: 1, agents: ["a"], backing: [] });

const stores: JournalThreadStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.dispose();
});

async function fresh(dir: string, o: ConstructorParameters<typeof JournalThreadStore>[1] = {}) {
  const s = new JournalThreadStore(dir, { clock: new FakeClock(), ...o });
  stores.push(s);
  await s.load();
  return s;
}

describe("thread journal", () => {
  it("matches a plain array model under any op sequence, across reopen and compaction", async () => {
    const op = fc.oneof(
      fc.record({ t: fc.constant("upsert" as const), id: fc.integer({ min: 0, max: 7 }), text: fc.string({ maxLength: 4 }) }),
      fc.record({ t: fc.constant("append" as const), id: fc.integer({ min: 0, max: 7 }), text: fc.string({ minLength: 1, maxLength: 4 }) }),
      fc.record({ t: fc.constant("remove" as const), id: fc.integer({ min: 0, max: 7 }) }),
      // A big upsert pushes the journal past the compaction threshold.
      fc.record({ t: fc.constant("big" as const), id: fc.integer({ min: 0, max: 1 }) }),
      fc.constant({ t: "flush" as const }),
      fc.constant({ t: "reopen" as const }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 40 }), async (script) => {
        const dir = tempDir("journal");
        let store = await fresh(dir);
        const model: Entry[] = [];
        for (const s of script) {
          if (s.t === "flush") {
            await store.flush();
            continue;
          }
          if (s.t === "reopen") {
            await store.dispose();
            store = await fresh(dir);
            continue;
          }
          const key = `agent_message:m${s.id}`;
          const i = model.findIndex((e) => e.key === key);
          let tx: TxOp;
          if (s.t === "upsert" || s.t === "big") {
            const e = msg(`m${s.id}`, s.t === "big" ? "x".repeat(40_000) : s.text);
            tx = { op: "upsert", entry: e };
            if (i >= 0) model[i] = e;
            else model.push(e);
          } else if (s.t === "append") {
            if (i < 0) continue;
            tx = { op: "append", key, part: 0, text: s.text };
            const cur = model[i] as Entry & { parts: { type: "text"; text: string }[] };
            const p0 = cur.parts[0];
            model[i] = msg(`m${s.id}`, p0.text + s.text);
          } else {
            tx = { op: "remove", key };
            if (i >= 0) model.splice(i, 1);
          }
          store.append("t", [tx]);
        }
        const all = await store.loadTail("t", 100);
        expect(all.entries).toEqual(model);
        await store.dispose();
        const again = await fresh(dir);
        expect((await again.loadTail("t", 100)).entries).toEqual(model);
        await again.dispose();
        fs.rmSync(dir, { recursive: true, force: true });
      }),
      { numRuns: 60 },
    );
  });

  it("pages from the tail backwards", async () => {
    const dir = tempDir("journal");
    const store = await fresh(dir);
    store.append("t", Array.from({ length: 10 }, (_, i) => ({ op: "upsert" as const, entry: msg(`m${i}`, `${i}`) })));
    await store.dispose();
    const s2 = await fresh(dir);
    const tail = await s2.loadTail("t", 4);
    expect(tail.entries.map((e) => e.key)).toEqual(["m6", "m7", "m8", "m9"].map((m) => `agent_message:${m}`));
    expect(tail.hasMore).toBe(true);
    const page = await s2.loadPage("t", tail.entries[0].key, 4);
    expect(page.entries.map((e) => e.key)).toEqual(["m2", "m3", "m4", "m5"].map((m) => `agent_message:${m}`));
    const first = await s2.loadPage("t", page.entries[0].key, 4);
    expect(first).toMatchObject({ hasMore: false });
    expect(first.entries).toHaveLength(2);
  });

  it("tolerates a torn last line and keeps appending after it", async () => {
    const dir = tempDir("journal");
    const store = await fresh(dir);
    store.append("t", [{ op: "upsert", entry: msg("a", "one") }, { op: "upsert", entry: msg("b", "two") }]);
    await store.dispose();
    const file = path.join(dir, "journals", "t.jsonl");
    fs.appendFileSync(file, '{"op":"upsert","key":"agent_message:c","entry":{"key":"agent_mes');

    const after = await fresh(dir);
    expect((await after.loadTail("t", 10)).entries.map((e) => e.key)).toEqual(["agent_message:a", "agent_message:b"]);
    after.append("t", [{ op: "upsert", entry: msg("d", "four") }]);
    await after.dispose();
    const again = await fresh(dir);
    expect((await again.loadTail("t", 10)).entries.map((e) => e.key)).toEqual(["agent_message:a", "agent_message:b", "agent_message:d"]);
  });

  it("migrates a 0.1.2 thread, images and diffs included, and drops the backup on the next open", async () => {
    const dir = tempDir("threads");
    const image = "iVBORw0KGgo" + "A".repeat(5000);
    const legacy: ChatEntry[] = [
      { id: "u1", kind: "user", ts: 1, parts: [{ type: "text", text: "fix it" }, { type: "image", data: image, mimeType: "image/png" }] },
      { id: "a1", kind: "agent", ts: 2, parts: [{ type: "text", text: "done" }] },
      {
        id: "t1",
        kind: "tool",
        ts: 3,
        tool: { toolCallId: "c1", kind: "edit", title: "Edit a.ts", status: "completed", content: [{ type: "diff", path: "/w/a.ts", oldText: "a\nb\n", newText: "a\nB\nc\n" }] },
      },
      { id: "ch1", kind: "changes", ts: 4, files: [{ path: "/w/a.ts", add: 2, del: 1 }], reverted: ["/w/a.ts"] },
      {
        id: "p1",
        kind: "permission",
        ts: 5,
        requestKey: "r1",
        toolCall: { toolCallId: "c2", title: "Run tests" },
        options: [{ optionId: "ok", name: "Allow", kind: "allow_once" }],
        state: "selected",
        selectedOptionId: "ok",
      },
    ];
    const old = new ThreadStore(dir);
    await old.load();
    old.put(meta("t-1"), legacy);
    await old.flush();

    const store = await fresh(dir);
    expect(store.getMeta("t-1")?.title).toBe("t-1");
    const { entries } = await store.loadTail("t-1", 50);
    expect(entries.map((e) => e.kind)).toEqual(["user_message", "agent_message", "tool_call", "changes", "permission"]);
    expect(entries[0]).toMatchObject({ parts: [{ type: "text", text: "fix it" }, { type: "image", data: image, mimeType: "image/png" }] });
    const tool = entries[2] as Extract<Entry, { kind: "tool_call" }>;
    expect(tool.content[0]).toMatchObject({ type: "diff", changes: [{ operation: "modify", path: "/w/a.ts" }], stats: { add: 2, del: 1 } });
    const diff = tool.content[0] as Extract<typeof tool.content[0], { type: "diff" }>;
    const body = new TextDecoder().decode(await store.getBlob(diff.patchRef!));
    expect(body).toContain("+B");
    expect(entries[3]).toMatchObject({ kind: "changes", files: [{ path: "/w/a.ts", operation: "modify", state: "reverted" }] });
    expect(entries[4]).toMatchObject({ kind: "permission", outcome: { outcome: "selected", optionId: "ok" } });

    const legacyFile = path.join(dir, "threads", "t-1.json");
    expect(fs.existsSync(legacyFile)).toBe(false);
    expect(fs.existsSync(`${legacyFile}.bak`)).toBe(true);
    await store.dispose();
    await (await fresh(dir)).loadTail("t-1", 1);
    expect(fs.existsSync(`${legacyFile}.bak`)).toBe(false);
  });

  it("never evicts a pinned thread or one with unsaved work", async () => {
    const store = await fresh(tempDir("journal"), { resident: 2 });
    store.pin("pinned");
    await store.loadTail("pinned", 1);
    store.append("busy", [{ op: "upsert", entry: msg("x", "unsaved") }]);
    await store.loadTail("busy", 1);
    for (let i = 0; i < 6; i++) await store.loadTail(`other${i}`, 1);
    expect(store.residentThreads()).toEqual(expect.arrayContaining(["pinned", "busy"]));
    expect(store.residentThreads().length).toBeLessThanOrEqual(3);
    store.unpin("pinned");
    await store.flush();
    await store.loadTail("other0", 1);
    expect(store.residentThreads()).not.toContain("pinned");
  });

  it("deletes a thread with its journal and the blobs no other thread uses", async () => {
    const dir = tempDir("journal");
    const deleted: string[] = [];
    const store = await fresh(dir, { changeRecords: { deleteThread: async (id) => void deleted.push(id) } });
    const img = (d: string): Entry => ({
      key: `user_message:${d.length}`,
      kind: "user_message",
      messageId: "u",
      ts: 1,
      parts: [{ type: "image", data: d, mimeType: "image/png" }],
    });
    const shared = "S".repeat(3000);
    const own = "O".repeat(4000);
    store.putMeta(meta("a"));
    store.putMeta(meta("b"));
    store.append("a", [{ op: "upsert", entry: img(shared) }, { op: "upsert", entry: img(own) }]);
    store.append("b", [{ op: "upsert", entry: img(shared) }]);
    await store.flush();
    const blobCount = () => fs.readdirSync(path.join(dir, "blobs")).flatMap((d) => fs.readdirSync(path.join(dir, "blobs", d))).length;
    expect(blobCount()).toBe(2);

    await store.deleteThread("a");
    expect(blobCount()).toBe(1);
    expect(fs.existsSync(path.join(dir, "journals", "a.jsonl"))).toBe(false);
    expect(deleted).toEqual(["a"]);
    expect(store.listMeta().map((m) => m.id)).toEqual(["b"]);
    const b = await (await fresh(dir)).loadTail("b", 5);
    expect(b.entries[0]).toMatchObject({ parts: [{ data: shared }] });
  });
});
