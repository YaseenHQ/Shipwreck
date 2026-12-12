import { beforeEach, describe, expect, it } from "vitest";
import type { ChangedFile, Entry, RevertResult } from "../../src/protocol";
import { Transcript } from "../../src/engine/transcript";
import { createDispatcher, type DispatchDeps } from "../../src/host/dispatch";
import { fake, resetFake } from "../vscode-fake";

const file = (p: string, state?: ChangedFile["state"]): ChangedFile => ({ path: p, operation: "modify", add: 1, del: 0, attribution: "session", ...(state ? { state } : {}) });

/** A dispatcher over one thread whose transcript holds a `changes` entry; the tracker only records calls. */
function setup(files: ChangedFile[]) {
  const transcript = new Transcript({ now: () => 0 });
  transcript.upsert({ key: "changes:turn1", kind: "changes", turnId: "turn1", files, ts: 0 } as Entry);
  const calls: string[] = [];
  const done: RevertResult = { status: "done", reverted: [], failed: [] };
  const changes: DispatchDeps["changes"] = {
    review: async () => undefined,
    keep: async () => undefined,
    revert: async (_t, turnIds, o) => (calls.push(`revert ${turnIds} ${o?.path ?? "*"}`), done),
    redo: async (_t, turnIds, p) => (calls.push(`redo ${turnIds} ${p ?? "*"}`), done),
  };
  const thread = { transcript, publish: () => undefined };
  const deps = { registry: { get: (id: string) => (id === "T" ? thread : undefined) }, changes } as unknown as DispatchDeps;
  const dispatch = createDispatcher(deps);
  const states = () => (transcript.get("changes:turn1") as Extract<Entry, { kind: "changes" }>).files.map((f) => [f.path, f.state ?? "pending"]);
  return { dispatch, calls, states, from: { viewId: "v", threadId: "T" } };
}

describe("Undo and Redo of a turn's changes", () => {
  beforeEach(resetFake);

  it("Redo puts back only what Undo restored", async () => {
    const t = setup([file("/w/a.ts"), file("/w/b.ts"), file("/w/kept.ts", "kept")]);
    fake.messageAnswer = "Undo";
    await t.dispatch({ type: "revertChanges", entryId: "changes:turn1", path: "/w/a.ts" }, t.from);
    expect(t.states()).toEqual([
      ["/w/a.ts", "reverted"],
      ["/w/b.ts", "pending"],
      ["/w/kept.ts", "kept"],
    ]);

    await t.dispatch({ type: "redoChanges", entryId: "changes:turn1" }, t.from);
    expect(t.states()).toEqual([
      ["/w/a.ts", "pending"],
      ["/w/b.ts", "pending"],
      ["/w/kept.ts", "kept"],
    ]);
    expect(t.calls).toEqual(["revert turn1 /w/a.ts", "redo turn1 *"]);
  });
});
