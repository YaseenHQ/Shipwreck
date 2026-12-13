import * as fs from "fs";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { blobId, GitRunner, LooseObjects } from "../../src/edits/gitHelpers";
import { RootStore } from "../../src/edits/rootStore";
import { findGit, git, makeRepo, tempDir, write } from "./repo";

describe("folder baseline", () => {
  it("reopens an unchanged folder from the stat cache without reading any file", async () => {
    const repo = makeRepo({ "src/a.ts": "a\n", "src/deep/b.ts": "b\n" });
    write(repo, "notes/untracked.txt", "u\n");
    // Files written within two seconds of a scan stay out of the cache; age them.
    const old = new Date(Date.now() - 60_000);
    for (const rel of ["src/a.ts", "src/deep/b.ts", "notes/untracked.txt"]) fs.utimesSync(path.join(repo, rel), old, old);
    const base = tempDir("store");
    const git = new GitRunner(findGit);

    const first = new RootStore(repo, base, git);
    await first.open();
    first.dispose();
    // Only the untracked file is read: git vouches for the two committed ones.
    expect(first.lastScanHashed).toBe(1);

    const second = new RootStore(repo, base, git);
    await second.open();
    second.dispose();
    expect(second.lastScanHashed).toBe(0);
    expect([...second.baseline.values()].map((s) => s.id).sort()).toEqual([...first.baseline.values()].map((s) => s.id).sort());
  });
});

describe("first scan", () => {
  it("takes unchanged tracked files from git and reads only the ones git cannot vouch for", async () => {
    const crlf = "one\r\ntwo\r\n";
    const repo = makeRepo({ "clean.ts": "clean\n", "edited.ts": "aaaa\n", "hidden.ts": "hide\n", "crlf.txt": crlf }, { "core.autocrlf": "true" });
    const old = new Date(Date.now() - 60_000);
    for (const rel of ["clean.ts", "edited.ts", "hidden.ts", "crlf.txt"]) fs.utimesSync(path.join(repo, rel), old, old);
    git(repo, "update-index", "--refresh");
    // Same size as before, so only git's own stat check can tell it changed.
    write(repo, "edited.ts", "bbbb\n");
    // Git is told to ignore edits to this one, so its index entry cannot be trusted.
    git(repo, "update-index", "--assume-unchanged", "hidden.ts");
    write(repo, "hidden.ts", "seen\n");
    fs.utimesSync(path.join(repo, "hidden.ts"), old, old);

    const store = new RootStore(repo, tempDir("store"), new GitRunner(findGit));
    await store.open();
    store.dispose();
    const ids = Object.fromEntries([...store.baseline.values()].map((s) => [path.basename(s.abs), s.id]));
    expect(ids).toEqual({
      "clean.ts": blobId(Buffer.from("clean\n")),
      "edited.ts": blobId(Buffer.from("bbbb\n")),
      "hidden.ts": blobId(Buffer.from("seen\n")),
      // The index holds the file with LF endings; the baseline must be the bytes on disk.
      "crlf.txt": blobId(Buffer.from(crlf)),
    });
    expect(store.lastScanHashed).toBe(3);
  });

  it("reads a file written after git vouched for it, even at the same size", async () => {
    const repo = makeRepo({ "a.ts": "a1\n", "b.ts": "b1\n" });
    const old = new Date(Date.now() - 60_000);
    for (const rel of ["a.ts", "b.ts"]) fs.utimesSync(path.join(repo, rel), old, old);
    git(repo, "update-index", "--refresh");
    // The write lands between git's listing and the scan's own stat, as an agent's write during a rescan can.
    const proto = RootStore.prototype as unknown as { blobSizes(ids: Set<string>): Promise<Map<string, number>> };
    const real = proto.blobSizes;
    vi.spyOn(proto, "blobSizes").mockImplementation(function (this: unknown, ids) {
      write(repo, "a.ts", "a2\n");
      return real.call(this, ids);
    });
    const store = new RootStore(repo, tempDir("store"), new GitRunner(findGit));
    try {
      await store.open();
    } finally {
      store.dispose();
      vi.restoreAllMocks();
    }
    const ids = Object.fromEntries([...store.baseline.values()].map((s) => [path.basename(s.abs), s.id]));
    expect(ids).toEqual({ "a.ts": blobId(Buffer.from("a2\n")), "b.ts": blobId(Buffer.from("b1\n")) });
    expect(store.lastScanHashed).toBe(1);
  });
});

describe("object store", () => {
  it("still knows its objects after maintenance packed them", async () => {
    const dir = tempDir("objects");
    git(dir, "init", "--quiet", "--bare", ".");
    const objects = new LooseObjects(path.join(dir, "objects"));
    const ids = await Promise.all(["one\n", "two\r\n"].map((t) => objects.writeBlob(Buffer.from(t))));
    await objects.flush();
    fs.writeFileSync(path.join(dir, "refs", "keep"), `${await objects.writeTree(ids)}\n`);
    git(dir, "gc", "--quiet");
    expect(fs.existsSync(path.join(dir, "objects", ids[0].slice(0, 2), ids[0].slice(2)))).toBe(false);

    const later = new LooseObjects(path.join(dir, "objects"));
    expect(ids.map((id) => later.has(id))).toEqual([true, true]);
    expect(later.has(blobId(Buffer.from("never stored\n")))).toBe(false);
  });
});
