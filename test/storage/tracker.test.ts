import * as fs from "fs";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { diskIo, EditTracker, type FileIo } from "../../src/edits/tracker";
import { ManualWatchSource } from "../../src/edits/watcher";
import { findGit, git, makeRepo, read, tempDir, write } from "./repo";

const open: EditTracker[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.dispose();
});

function tracker(baseDir = tempDir("store"), io?: FileIo) {
  const watch = new ManualWatchSource();
  const t = new EditTracker({ baseDir, git: findGit, watch, maintenanceDelayMs: 0, ...(io ? { io } : {}) });
  open.push(t);
  return { t, watch, baseDir };
}

describe("change tracking", () => {
  it("attributes concurrent sessions, and Undo on one leaves the other's work intact", async () => {
    const repo = makeRepo({ "a.txt": "a1\n", "b.txt": "b1\n", "c.txt": "c1\n" });
    const { t, watch } = tracker();
    t.bindThread("s1", "thread-1");
    t.bindThread("s2", "thread-2");
    const f1 = await t.begin("s1", [repo]);
    const f2 = await t.begin("s2", [repo]);

    const a = write(repo, "a.txt", "a2 by session one\n");
    t.touch("s1", [a]);
    const b = write(repo, "b.txt", "b2 by session two\n");
    t.touch("s2", [b]);
    const c = write(repo, "c.txt", "c2 by the user\n");
    watch.fire(a, b, c);

    const one = await t.finish("s1", f1.turnId);
    const two = await t.finish("s2", f2.turnId);
    const view = (files: { path: string; attribution: string }[]) =>
      Object.fromEntries(files.map((f) => [path.basename(f.path), f.attribution]));
    expect(view(one)).toEqual({ "a.txt": "session", "b.txt": "other", "c.txt": "other" });
    expect(view(two)).toEqual({ "a.txt": "other", "b.txt": "session", "c.txt": "other" });
    expect(one.find((f) => f.path === a)).toMatchObject({ operation: "modify", add: 1, del: 1 });

    const r = await t.revert("thread-1", [f1.turnId]);
    expect(r).toEqual({ status: "done", reverted: [a], failed: [] });
    expect(read(repo, "a.txt")).toBe("a1\n");
    expect(read(repo, "b.txt")).toBe("b2 by session two\n");
    expect(read(repo, "c.txt")).toBe("c2 by the user\n");
  });

  it("shares one folder store between sessions that start at the same moment", async () => {
    const repo = makeRepo({ "a.txt": "a1\n", "b.txt": "b1\n" });
    const watch = new ManualWatchSource();
    let watchers = 0;
    const t = new EditTracker({
      baseDir: tempDir("store"),
      git: findGit,
      maintenanceDelayMs: 0,
      watch: {
        watch: (root, onChange, onOverflow) => {
          watchers++;
          const sub = watch.watch(root, onChange, onOverflow);
          return { dispose: () => (watchers--, sub.dispose()) };
        },
      },
    });
    open.push(t);
    const [, f1, f2] = await Promise.all([t.prepare([repo]), t.begin("s1", [repo]), t.begin("s2", [repo])]);
    expect(watchers).toBe(1);
    const a = write(repo, "a.txt", "a2\n");
    t.touch("s1", [a]);
    const b = write(repo, "b.txt", "b2\n");
    t.touch("s2", [b]);
    watch.fire(a, b);

    const view = (files: { path: string; attribution: string }[]) =>
      Object.fromEntries(files.map((f) => [path.basename(f.path), f.attribution]));
    expect(view(await t.finish("s1", f1.turnId))).toEqual({ "a.txt": "session", "b.txt": "other" });
    expect(view(await t.finish("s2", f2.turnId))).toEqual({ "a.txt": "other", "b.txt": "session" });
  });

  it("records a deleted and a renamed folder from the folder events alone, and undoes both", async () => {
    const repo = makeRepo({ "gone/a.ts": "a\n", "gone/deep/b.ts": "b\n", "old/c.ts": "c\n", "keep.ts": "k\n" });
    write(repo, "old/untracked.txt", "u\n");
    const { t, watch } = tracker();
    const fence = await t.begin("s", [repo]);
    const gone = path.join(repo, "gone");
    const oldDir = path.join(repo, "old");
    const newDir = path.join(repo, "new");
    // The agent's tool call names the folders, as a terminal command's locations would.
    t.touch("s", [gone, oldDir, newDir]);
    fs.rmSync(gone, { recursive: true });
    fs.renameSync(oldDir, newDir);
    watch.fire(gone, oldDir, newDir);

    const files = await t.finish("s", fence.turnId);
    const view = Object.fromEntries(files.map((f) => [path.relative(repo, f.path).split(path.sep).join("/"), f.operation]));
    expect(view).toEqual({
      "gone/a.ts": "delete",
      "gone/deep/b.ts": "delete",
      "old/c.ts": "delete",
      "old/untracked.txt": "delete",
      "new/c.ts": "add",
      "new/untracked.txt": "add",
    });

    expect(await t.revert("s", [fence.turnId])).toMatchObject({ status: "done", failed: [] });
    expect(read(repo, "gone/deep/b.ts")).toBe("b\n");
    expect(read(repo, "old/c.ts")).toBe("c\n");
    expect(read(repo, "old/untracked.txt")).toBe("u\n");
    expect(fs.existsSync(path.join(newDir, "c.ts"))).toBe(false);
  });

  it("asks before discarding editor edits made during the turn, and keeps later edits with a three-way undo", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const repo = makeRepo({ "doc.txt": lines.join("\n") + "\n", "notes.txt": "n1\n" });
    const { t, watch } = tracker();
    const fence = await t.begin("s", [repo]);
    const doc = path.join(repo, "doc.txt");
    const notes = path.join(repo, "notes.txt");
    t.touch("s", [doc, notes]);
    // The agent changes line 1 of doc; the user types in notes while the turn runs.
    write(repo, "doc.txt", lines.map((l, i) => (i === 1 ? "line 1 changed by the agent" : l)).join("\n") + "\n");
    write(repo, "notes.txt", "n1\nagent note\nuser typed this\n");
    t.noteEditorEdit(notes);
    watch.fire(doc, notes);
    await t.finish("s", fence.turnId);

    // After the turn, the user edits line 25 of doc.
    const later = lines.map((l, i) => (i === 1 ? "line 1 changed by the agent" : i === 25 ? "line 25 user edit" : l));
    write(repo, "doc.txt", later.join("\n") + "\n");

    expect(await t.revert("s", [fence.turnId])).toEqual({ status: "confirm", editorEdited: [notes] });
    expect(read(repo, "notes.txt")).toBe("n1\nagent note\nuser typed this\n");

    const done = await t.revert("s", [fence.turnId], { discardEditorEdits: true });
    expect(done).toMatchObject({ status: "done", failed: [] });
    expect(read(repo, "notes.txt")).toBe("n1\n");
    expect(read(repo, "doc.txt")).toBe(lines.map((l, i) => (i === 25 ? "line 25 user edit" : l)).join("\n") + "\n");

    // Redo puts the agent's change back on top of the user's edit.
    await t.redo("s", [fence.turnId], doc);
    expect(read(repo, "doc.txt")).toBe(later.join("\n") + "\n");
  });

  it("keeps unsaved editor edits made after the turn when undoing it", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const repo = makeRepo({ "doc.txt": lines.join("\n") + "\n", "clash.txt": "c1\n" });
    const doc = path.join(repo, "doc.txt");
    const clash = path.join(repo, "clash.txt");
    // Editor buffers with edits not saved yet, as the host's buffer io reports them.
    const buffers = new Map<string, string>();
    const io: FileIo = {
      unsaved: async (p) => (buffers.has(p) ? Buffer.from(buffers.get(p)!) : undefined),
      write: async (p, b) => {
        buffers.delete(p);
        await diskIo.write(p, b);
      },
      remove: diskIo.remove,
    };
    const { t, watch } = tracker(undefined, io);
    const fence = await t.begin("s", [repo]);
    t.touch("s", [doc, clash]);
    const agent = lines.map((l, i) => (i === 1 ? "line 1 by the agent" : l));
    write(repo, "doc.txt", agent.join("\n") + "\n");
    write(repo, "clash.txt", "c2 by the agent\n");
    watch.fire(doc, clash);
    await t.finish("s", fence.turnId);

    buffers.set(doc, agent.map((l, i) => (i === 25 ? "line 25 typed, not saved" : l)).join("\n") + "\n");
    buffers.set(clash, "c3 typed over the agent's line\n");
    const r = await t.revert("s", [fence.turnId]);
    expect(r).toMatchObject({ status: "done", reverted: [doc], failed: [{ path: clash }] });
    expect(read(repo, "doc.txt")).toBe(lines.map((l, i) => (i === 25 ? "line 25 typed, not saved" : l)).join("\n") + "\n");
    expect(read(repo, "clash.txt")).toBe("c2 by the agent\n");
    expect(buffers.get(clash)).toBe("c3 typed over the agent's line\n");
  });

  it("releases a deleted thread's records after maintenance packed their refs", async () => {
    const repo = makeRepo({ "a.txt": "a1\n" });
    const { t, watch, baseDir } = tracker();
    t.bindThread("s", "thread");
    for (const body of ["a2\n", "a3\n"]) {
      const fence = await t.begin("s", [repo]);
      const a = write(repo, "a.txt", body);
      watch.fire(a);
      await t.finish("s", fence.turnId);
    }
    await t.flush();
    const [store] = fs.readdirSync(path.join(baseDir, "stores"));
    const refs = () => git(path.join(baseDir, "stores", store, "git"), "for-each-ref", "refs/shipwreck/records").trim().split("\n").filter(Boolean);
    expect(refs()).toHaveLength(2);

    await t.maintain();
    await t.deleteThread("thread");
    expect(refs()).toEqual([]);
  });

  it("restores CRLF and mixed line endings byte for byte, from a fresh instance", async () => {
    const original = Buffer.from("one\r\ntwo\r\nthree\nfour\r\n");
    const repo = makeRepo({ "w.txt": original, ".gitattributes": "* text=auto\n" }, { "core.autocrlf": "true" });
    // The checkout rewrote line endings; put the exact bytes back as the user's working copy.
    write(repo, "w.txt", original);
    const baseDir = tempDir("store");
    const first = tracker(baseDir);
    const fence = await first.t.begin("s", [repo]);
    const w = write(repo, "w.txt", "rewritten\n");
    first.t.touch("s", [w]);
    first.watch.fire(w);
    expect(await first.t.finish("s", fence.turnId)).toHaveLength(1);
    await first.t.flush();
    first.t.dispose();

    const second = tracker(baseDir);
    expect(await second.t.revert("s", [fence.turnId])).toMatchObject({ status: "done", reverted: [w] });
    expect(fs.readFileSync(w).equals(original)).toBe(true);
  });

  it("records structured move, copy and binary changes as whole files and undoes them", async () => {
    const repo = makeRepo({ "old.ts": "export const x = 1;\n", "src.ts": "export const y = 2;\n" });
    const { t, watch } = tracker();
    const fence = await t.begin("s", [repo]);
    const oldP = path.join(repo, "old.ts");
    const newP = path.join(repo, "moved", "new.ts");
    const srcP = path.join(repo, "src.ts");
    const copyP = path.join(repo, "copy.ts");
    const binP = path.join(repo, "logo.bin");
    const res = await t.ingestDiff("s", {
      changes: [
        { operation: "move", path: newP, oldPath: oldP },
        { operation: "copy", path: copyP, oldPath: srcP },
        { operation: "add", path: binP, fileType: "binary" },
      ],
      patch: {
        format: "git_patch",
        text: `--- ${oldP}\n+++ ${newP}\n@@ -1 +1,2 @@\n export const x = 1;\n+export const z = 3;\n`,
      },
    });
    expect(res.stats).toEqual({ add: 1, del: 0 });
    fs.mkdirSync(path.dirname(newP));
    fs.renameSync(oldP, newP);
    fs.appendFileSync(newP, "export const z = 3;\n");
    fs.copyFileSync(srcP, copyP);
    fs.writeFileSync(binP, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));
    watch.fire(oldP, newP, copyP, binP);

    const files = await t.finish("s", fence.turnId);
    const byName = Object.fromEntries(files.map((f) => [path.basename(f.path), f]));
    expect(Object.keys(byName).sort()).toEqual(["copy.ts", "logo.bin", "new.ts"]);
    expect(byName["new.ts"]).toMatchObject({ operation: "move", oldPath: oldP, attribution: "session" });
    expect(byName["copy.ts"]).toMatchObject({ operation: "copy", oldPath: srcP });
    expect(byName["logo.bin"]).toMatchObject({ operation: "add", binary: true });

    const undo = await t.revert("s", [fence.turnId]);
    expect(undo).toMatchObject({ status: "done", failed: [] });
    expect(read(repo, "old.ts")).toBe("export const x = 1;\n");
    expect(fs.existsSync(newP)).toBe(false);
    expect(fs.existsSync(copyP)).toBe(false);
    expect(fs.existsSync(binP)).toBe(false);
    expect(read(repo, "src.ts")).toBe("export const y = 2;\n");
  });
});
