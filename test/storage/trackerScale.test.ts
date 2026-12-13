/**
 * Change tracking when the watcher cannot keep up (lost events, bursts past
 * the dirty limit, forced rescans), and Undo when two chats edit one file in
 * overlapping turns.
 */
import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RootStore } from "../../src/edits/rootStore";
import { EditTracker } from "../../src/edits/tracker";
import { DIRTY_LIMIT, DirtySet, ManualWatchSource } from "../../src/edits/watcher";
import { findGit, makeRepo, read, tempDir, write } from "./repo";

const open: EditTracker[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.dispose();
  vi.restoreAllMocks();
});

function tracker(overflowSettleMs?: number) {
  const watch = new ManualWatchSource();
  const t = new EditTracker({
    baseDir: tempDir("store"),
    git: findGit,
    watch,
    maintenanceDelayMs: 0,
    ...(overflowSettleMs !== undefined ? { overflowSettleMs } : {}),
  });
  open.push(t);
  return { t, watch };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await pause(5);
  }
}

const byName = (files: { path: string; operation: string }[]) => Object.fromEntries(files.map((f) => [path.basename(f.path), f.operation]));

describe("lost watcher events", () => {
  it("rescans at the end of a turn whose events were lost, with exact before-images for Undo", async () => {
    const repo = makeRepo({ "a.txt": "a1\n", "b.txt": "b1\n", "keep.txt": "k\n" });
    const { t, watch } = tracker();
    const fence = await t.begin("s", [repo]);
    write(repo, "a.txt", "a2\n");
    fs.rmSync(path.join(repo, "b.txt"));
    write(repo, "c.txt", "c new\n");
    // None of these reached the tracker: the watcher only says it dropped events.
    watch.overflow();

    const files = await t.finish("s", fence.turnId);
    expect(byName(files)).toEqual({ "a.txt": "modify", "b.txt": "delete", "c.txt": "add" });

    const r = await t.revert("s", [fence.turnId], { path: path.join(repo, "a.txt") });
    expect(r).toMatchObject({ status: "done", failed: [] });
    await t.revert("s", [fence.turnId], { path: path.join(repo, "b.txt") });
    await t.revert("s", [fence.turnId], { path: path.join(repo, "c.txt") });
    expect([read(repo, "a.txt"), read(repo, "b.txt"), read(repo, "c.txt")]).toEqual(["a1\n", "b1\n", undefined]);
  });

  it("keeps the turn's before-image when a background rescan moves the baseline mid-turn", async () => {
    const repo = makeRepo({ "a.txt": "a1\n", "d.txt": "d1\n" });
    const { t, watch } = tracker(10);
    const refresh = vi.spyOn(RootStore.prototype, "refresh");
    const fence = await t.begin("s", [repo]);
    const a = write(repo, "a.txt", "a2\n");
    t.touch("s", [a]);
    watch.overflow();
    await until(() => refresh.mock.calls.length >= 2); // begin's refresh, then the background rescan
    await refresh.mock.results[1].value;

    // Later edits in the same turn arrive as ordinary events again.
    write(repo, "a.txt", "a3\n");
    const d = write(repo, "d.txt", "d2\n");
    watch.fire(a, d);
    const files = await t.finish("s", fence.turnId);
    expect(byName(files)).toEqual({ "a.txt": "modify", "d.txt": "modify" });

    await t.revert("s", [fence.turnId], { path: a });
    expect(read(repo, "a.txt")).toBe("a1\n");
  });

  it("rescans in the background once a burst past the dirty limit has settled", async () => {
    const repo = makeRepo({ "a.txt": "a1\n" });
    const { t, watch } = tracker(150);
    await t.prepare([repo]);
    const refresh = vi.spyOn(RootStore.prototype, "refresh");
    // A branch switch between turns: more paths than are worth hashing one by one.
    write(repo, "a.txt", "a2 from the other branch\n");
    watch.fire(...Array.from({ length: DIRTY_LIMIT + 1 }, (_, i) => path.join(repo, `gen/f${i}.ts`)));
    // The burst goes on: no rescan while events keep coming.
    for (let i = 0; i < 20; i++) {
      watch.fire(path.join(repo, `gen/more${i}.ts`));
      await pause(10);
    }
    expect(refresh).not.toHaveBeenCalled();
    await until(() => refresh.mock.calls.length > 0);
    await refresh.mock.results[0].value;
    expect(refresh).toHaveBeenCalledTimes(1);

    // The switch belongs to no turn, and the next turn does not have to rescan.
    const fence = await t.begin("s", [repo]);
    expect(await t.finish("s", fence.turnId)).toEqual([]);
  });

  it("markStale picks up changes made without events, between turns and during one", async () => {
    const repo = makeRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
    const { t } = tracker();
    await t.prepare([repo]);
    write(repo, "a.txt", "a2 while unfocused\n");
    t.markStale(repo);
    const fence = await t.begin("s", [repo]);
    const b = write(repo, "b.txt", "b2\n");
    t.markStale();
    const files = await t.finish("s", fence.turnId);
    expect(files).toEqual([expect.objectContaining({ path: b, operation: "modify" })]);
  });

  it("a dirty set past its limit asks for a rescan and starts over once drained", () => {
    const d = new DirtySet();
    for (let i = 0; i <= DIRTY_LIMIT; i++) d.add(`/r/f${i}`);
    expect(d.needsRescan).toBe(true);
    expect(d.size).toBe(0);
    d.add("/r/late");
    expect(d.drain()).toEqual({ paths: [], rescan: true });
    d.add("/r/next");
    expect(d.drain()).toEqual({ paths: ["/r/next"], rescan: false });
  });
});

describe("two chats editing one file", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const body = (edits: Record<number, string>) => lines.map((l, i) => edits[i] ?? l).join("\n") + "\n";

  it("refuses to undo a file both chats edited in overlapping turns, and undoes the rest", async () => {
    const repo = makeRepo({ "shared.txt": body({}), "own.txt": "o1\n" });
    const { t, watch } = tracker();
    const f1 = await t.begin("s1", [repo]);
    const f2 = await t.begin("s2", [repo]);
    const shared = path.join(repo, "shared.txt");
    await t.beforeWrite("s1", shared);
    write(repo, "shared.txt", body({ 1: "line 1 by chat one" }));
    const own = write(repo, "own.txt", "o2 by chat one\n");
    t.touch("s1", [own]);
    await t.beforeWrite("s2", shared);
    write(repo, "shared.txt", body({ 1: "line 1 by chat one", 20: "line 20 by chat two" }));
    watch.fire(shared, own);
    await t.finish("s1", f1.turnId);
    await t.finish("s2", f2.turnId);
    const both = body({ 1: "line 1 by chat one", 20: "line 20 by chat two" });

    const two = await t.revert("s2", [f2.turnId]);
    expect(two).toMatchObject({ status: "done", reverted: [], failed: [{ path: shared, error: expect.stringMatching(/another chat/) }] });
    expect(read(repo, "shared.txt")).toBe(both);

    const one = await t.revert("s1", [f1.turnId]);
    expect(one).toMatchObject({ status: "done", reverted: [own], failed: [{ path: shared }] });
    expect(read(repo, "shared.txt")).toBe(both);
    expect(read(repo, "own.txt")).toBe("o1\n");
  });

  it("lets a chat undo its edit of a file another chat only read", async () => {
    const repo = makeRepo({ "shared.txt": body({}) });
    const { t, watch } = tracker();
    const shared = path.join(repo, "shared.txt");
    const f2 = await t.begin("s2", [repo]);
    t.touch("s2", [shared], true); // chat two's read tool names the file before chat one's turn begins
    const f1 = await t.begin("s1", [repo]);
    t.touch("s2", [shared], true); // and reads it again while chat one edits it
    await t.beforeWrite("s1", shared);
    write(repo, "shared.txt", body({ 3: "line 3 by chat one" }));
    watch.fire(shared);
    await t.finish("s1", f1.turnId);
    await t.finish("s2", f2.turnId);
    expect(await t.revert("s1", [f1.turnId])).toMatchObject({ status: "done", reverted: [shared], failed: [] });
    expect(read(repo, "shared.txt")).toBe(body({}));
  });

  it("treats a file another running chat named before the turn began as shared", async () => {
    const repo = makeRepo({ "shared.txt": body({}) });
    const { t, watch } = tracker();
    const shared = path.join(repo, "shared.txt");
    const f2 = await t.begin("s2", [repo]);
    t.touch("s2", [shared]); // announced by a tool call; the write comes later
    const f1 = await t.begin("s1", [repo]);
    t.touch("s1", [shared]);
    write(repo, "shared.txt", body({ 3: "line 3 by chat one" }));
    write(repo, "shared.txt", body({ 3: "line 3 by chat one", 25: "line 25 by chat two" }));
    watch.fire(shared);
    await t.finish("s1", f1.turnId);
    await t.finish("s2", f2.turnId);
    expect(await t.revert("s1", [f1.turnId])).toMatchObject({ failed: [{ path: shared }] });
  });

  it("still undoes with a merge when the other chat's turn started after this one ended", async () => {
    const repo = makeRepo({ "shared.txt": body({}) });
    const { t, watch } = tracker();
    const shared = path.join(repo, "shared.txt");
    const f1 = await t.begin("s1", [repo]);
    t.touch("s1", [shared]);
    write(repo, "shared.txt", body({ 1: "line 1 by chat one" }));
    watch.fire(shared);
    await t.finish("s1", f1.turnId);

    const f2 = await t.begin("s2", [repo]);
    t.touch("s2", [shared]);
    write(repo, "shared.txt", body({ 1: "line 1 by chat one", 20: "line 20 by chat two" }));
    watch.fire(shared);
    await t.finish("s2", f2.turnId);

    expect(await t.revert("s1", [f1.turnId])).toEqual({ status: "done", reverted: [shared], failed: [] });
    expect(read(repo, "shared.txt")).toBe(body({ 20: "line 20 by chat two" }));
  });
});
