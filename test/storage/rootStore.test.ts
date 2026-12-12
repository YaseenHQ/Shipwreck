import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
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
    expect(first.lastScanHashed).toBe(3);

    const second = new RootStore(repo, base, git);
    await second.open();
    second.dispose();
    expect(second.lastScanHashed).toBe(0);
    expect([...second.baseline.values()].map((s) => s.id).sort()).toEqual([...first.baseline.values()].map((s) => s.id).sort());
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
