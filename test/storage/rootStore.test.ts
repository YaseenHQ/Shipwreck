import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { GitRunner } from "../../src/edits/gitHelpers";
import { RootStore } from "../../src/edits/rootStore";
import { findGit, makeRepo, tempDir, write } from "./repo";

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
