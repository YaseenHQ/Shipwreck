import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { findOnPath, resolveCommand } from "../../src/acp/process";
import { ManualWatchSource } from "../../src/edits/watcher";
import { Snapshotter, type SnapshotChange } from "../../src/snapshots";
import { findGit, git, makeRepo, tempDir, write } from "./repo";

const byRel = (changes: SnapshotChange[]) => Object.fromEntries(changes.map((c) => [c.rel, c.status]));
const sha = (f: string) => crypto.createHash("sha1").update(fs.readFileSync(f)).digest("hex");
const countFiles = (dir: string): number =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? countFiles(path.join(dir, e.name)) : 1), 0);

describe("legacy Snapshotter", () => {
  it("snapshots a repository without touching its index, refs or objects, byte for byte", async () => {
    const crlf = Buffer.from("one\r\ntwo\r\n");
    const repo = makeRepo({ "a.txt": crlf, "b.txt": "bee\n", ".gitignore": "ignored/\n" });
    write(repo, "staged.txt", "staged by the user\n");
    git(repo, "add", "staged.txt");
    const indexBefore = sha(path.join(repo, ".git", "index"));
    const objectsBefore = countFiles(path.join(repo, ".git", "objects"));
    const snaps = new Snapshotter(tempDir("snap"), findGit);

    const before = (await snaps.take(repo))!;
    write(repo, "a.txt", "changed\r\n");
    fs.rmSync(path.join(repo, "b.txt"));
    write(repo, "ü new file.txt", "new\n");
    const bin = crypto.randomBytes(2048);
    write(repo, "blob.bin", bin);
    write(repo, "ignored/x.txt", "ignored\n");
    const after = (await snaps.take(repo))!;

    expect(byRel(await snaps.diff(before, after))).toEqual({ "a.txt": "M", "b.txt": "D", "blob.bin": "A", "ü new file.txt": "A" });
    expect((await snaps.read(before, "a.txt"))?.equals(crlf)).toBe(true);
    expect(await snaps.read(before, "ü new file.txt")).toBeNull();
    expect((await snaps.read(before, "b.txt"))?.toString()).toBe("bee\n");
    expect((await snaps.read(after, "blob.bin"))?.equals(bin)).toBe(true);
    expect((await snaps.read(before, "staged.txt"))?.toString()).toBe("staged by the user\n");
    expect(sha(path.join(repo, ".git", "index"))).toBe(indexBefore);
    expect(git(repo, "for-each-ref").trim().split("\n")).toHaveLength(1);
    expect(countFiles(path.join(repo, ".git", "objects"))).toBe(objectsBefore);
    const again = (await snaps.take(repo))!;
    expect(again.tree).toBe(after.tree);
  });

  it("uses a private store for plain folders and skips dependency folders", async () => {
    const plain = tempDir("plain");
    write(plain, "main.py", "print(1)\n");
    write(plain, "node_modules/dep/i.js", "x\n");
    const snaps = new Snapshotter(tempDir("snap"), findGit);
    const before = (await snaps.take(plain))!;
    expect(fs.existsSync(path.join(plain, ".git"))).toBe(false);
    write(plain, "main.py", "print(2)\n");
    write(plain, "node_modules/dep/i.js", "y\n");
    write(plain, "new.py", "pass\n");
    const after = (await snaps.take(plain))!;
    expect(byRel(await snaps.diff(before, after))).toEqual({ "main.py": "M", "new.py": "A" });
    expect((await snaps.read(before, "main.py"))?.toString()).toBe("print(1)\n");
    expect(await snaps.take(path.join(plain, "missing"))).toBeUndefined();
    expect(await new Snapshotter(tempDir("snap"), async () => undefined).take(plain)).toBeUndefined();
  });

  it("recovers from a stale index.lock left by a killed git", async () => {
    const repo = makeRepo({ "a.txt": "1\n" });
    const snaps = new Snapshotter(tempDir("snap"), findGit);
    const first = (await snaps.take(repo))!;
    const lock = `${first.store.indexFile}.lock`;
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    write(repo, "a.txt", "2\n");
    const second = await snaps.take(repo);
    expect(second).toBeDefined();
    expect(byRel(await snaps.diff(first, second!))).toEqual({ "a.txt": "M" });
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("reuses the last tree until the watcher reports a change", async () => {
    const repo = makeRepo({ "a.txt": "1\n" });
    const watch = new ManualWatchSource();
    const snaps = new Snapshotter(tempDir("snap"), findGit, watch);
    const end = (await snaps.take(repo))!;
    const a = write(repo, "a.txt", "2\n");
    expect(await snaps.take(repo)).toBe(end);
    watch.fire(a);
    const next = (await snaps.take(repo))!;
    expect(byRel(await snaps.diff(end, next))).toEqual({ "a.txt": "M" });
  });
});

describe("git lookup", () => {
  it("resolves git from absolute PATH folders, never the working directory", () => {
    const planted = tempDir("planted");
    fs.writeFileSync(path.join(planted, process.platform === "win32" ? "git.exe" : "git"), "", { mode: 0o755 });
    const savedPath = process.env.PATH;
    const savedCwd = process.cwd();
    try {
      process.chdir(planted);
      process.env.PATH = `.${path.delimiter}${savedPath}`;
      const found = findOnPath("git");
      expect(found && path.isAbsolute(found)).toBe(true);
      expect(found!.toLowerCase().startsWith(planted.toLowerCase())).toBe(false);
      expect(resolveCommand("git")).toBe(found);
      expect(resolveCommand(path.join(planted, "git"))).toBe(path.join(planted, "git"));
      expect(() => resolveCommand("no-such-command-shipwreck")).toThrow(/command not found on PATH/);
    } finally {
      process.chdir(savedCwd);
      process.env.PATH = savedPath;
    }
  });
});
