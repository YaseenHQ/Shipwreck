/*
 * Bench sections for the 0.2.0 change tracker and thread journal; loaded by
 * scripts/bench.js, which passes its helpers in.
 *
 *   threadsJournal   append per turn and tail load at 50, 200 and 500 turns
 *   changeTracking   fence, per-turn tracking and Undo on the large repo (--repo)
 *
 * The watcher is driven by hand: VS Code's FileSystemWatcher delivers the
 * changed paths, and its own cost is not part of the tracker.
 */
"use strict";
const cp = require("child_process");
const fs = require("fs");
const path = require("path");

/* ---------- thread journal ---------- */

function turnOps(t, body, image) {
  const ts = t;
  const user = { key: `user_message:u${t}`, kind: "user_message", messageId: `u${t}`, ts, parts: [{ type: "text", text: "please fix ".repeat(20) }] };
  if (image) user.parts.push({ type: "image", mimeType: "image/png", data: image });
  const agentKey = `agent_message:a${t}`;
  const ops = [
    { op: "upsert", entry: user },
    { op: "upsert", entry: { key: agentKey, kind: "agent_message", messageId: `a${t}`, ts, parts: [{ type: "text", text: "" }] } },
  ];
  // The agent's reply streams in 100 chunks; the store coalesces them into one line.
  for (let c = 0; c < 100; c++) ops.push({ op: "append", key: agentKey, part: 0, text: "ok ".repeat(7) });
  for (let k = 0; k < 5; k++) {
    const id = `t${t}-${k}`;
    ops.push({
      op: "upsert",
      entry: {
        key: `tool_call:${id}`,
        kind: "tool_call",
        toolCallId: id,
        title: "Edit a.ts",
        toolKind: "edit",
        status: "in_progress",
        locations: [{ path: "/x/a.ts" }],
        content: [{ type: "diff", changes: [{ operation: "modify", path: "/x/a.ts" }], patchRef: body, stats: { add: 1, del: 1 } }],
        canCancel: false,
      },
    });
    ops.push({ op: "patch", key: `tool_call:${id}`, fields: { status: "completed" } });
  }
  return ops;
}

async function benchThreadsJournal({ bundle, tmp, round, median, now }) {
  const { JournalThreadStore } = bundle("journal", 'export { JournalThreadStore } from "./src/threads/journalStore";')();
  const out = {};
  for (const turns of [50, 200, 500]) {
    const dir = path.join(tmp, `journal-${turns}`);
    const store = new JournalThreadStore(dir);
    await store.load();
    // The same 20 KB diff body every turn, as in the 0.1.2 bench; out of line it is stored once.
    const body = await store.putBlob("x".repeat(20000) + "\n", "text/x-diff");
    const image = "A".repeat(400000);
    let t = now();
    for (let i = 0; i < turns; i++) {
      store.append("t", turnOps(i, body, i % 25 === 0 ? image : undefined));
      if (i % 10 === 9) await store.flush();
    }
    await store.flush();
    const writeAllMs = now() - t;
    const appendRuns = [];
    for (let r = 0; r < 7; r++) {
      store.append("t", turnOps(turns + r, body));
      t = now();
      await store.flush();
      appendRuns.push(now() - t);
    }
    await store.dispose();
    const tailRuns = [];
    let tail;
    for (let r = 0; r < 3; r++) {
      const fresh = new JournalThreadStore(dir);
      await fresh.load();
      t = now();
      tail = await fresh.loadTail("t", 50);
      tailRuns.push(now() - t);
      await fresh.dispose();
    }
    if (tail.entries.length !== 50 || !tail.hasMore) throw new Error("journal bench: tail load lost entries");
    const file = path.join(dir, "journals", "t.jsonl");
    out[`turns${turns}`] = {
      entries: (turns + 7) * 7,
      journalMiB: round(fs.statSync(file).size / 1048576),
      writeAllMs: round(writeAllMs),
      appendTurnMs: round(median(appendRuns)),
      tailLoad50Ms: round(median(tailRuns)),
    };
  }
  return out;
}

/* ---------- change tracking on a large repo ---------- */

async function benchChangeTracking({ bundle, tmp, round, median, now }, repo) {
  const { EditTracker, ManualWatchSource } = bundle(
    "tracker",
    'export { EditTracker } from "./src/edits/tracker"; export { ManualWatchSource } from "./src/edits/watcher";',
  )();
  const watch = new ManualWatchSource();
  const tracker = new EditTracker({ baseDir: path.join(tmp, "edits"), git: async () => "git", watch, maintenanceDelayMs: 0 });
  const tracked = cp.execFileSync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 1 << 28 }).toString().split("\0").filter(Boolean);
  let t = now();
  await tracker.prepare([repo]);
  const firstOpenMs = now() - t;

  const runs = [];
  try {
    for (let turn = 0; turn < 5; turn++) {
      const session = `s${turn}`;
      t = now();
      const fence = await tracker.begin(session, [repo]);
      const fenceMs = now() - t;
      const changed = [];
      for (let i = 0; i < 20; i++) {
        const p = path.join(repo, tracked[(i * 2477 + turn * 131) % tracked.length]);
        fs.appendFileSync(p, `// edit ${turn}.${i}\n`);
        changed.push(p);
      }
      for (let i = 0; i < 5; i++) {
        const p = path.join(repo, `new${i}.ts`);
        fs.writeFileSync(p, `export const t${turn} = ${i};\n`);
        changed.push(p);
      }
      tracker.touch(session, changed);
      watch.fire(...changed);
      t = now();
      const files = await tracker.finish(session, fence.turnId);
      const finishMs = now() - t;
      if (files.length !== 25) throw new Error(`tracker bench: expected 25 changed files, got ${files.length}`);
      t = now();
      const undo = await tracker.revert(session, [fence.turnId]);
      const undoMs = now() - t;
      if (undo.status !== "done" || undo.reverted.length !== 25 || undo.failed.length) {
        throw new Error(`tracker bench: undo incomplete ${JSON.stringify(undo).slice(0, 300)}`);
      }
      watch.fire(...changed);
      runs.push({ fenceMs, finishMs, perTurnMs: fenceMs + finishMs, undoMs });
    }
  } finally {
    await tracker.flush();
    tracker.dispose();
    cp.execFileSync("git", ["checkout", "--", "."], { cwd: repo });
    for (let i = 0; i < 5; i++) fs.rmSync(path.join(repo, `new${i}.ts`), { force: true });
  }
  const m = (k) => round(median(runs.map((r) => r[k])));
  return {
    files: tracked.length,
    changedFilesPerTurn: 25,
    firstOpenMs: round(firstOpenMs),
    fenceMs: m("fenceMs"),
    finishMs: m("finishMs"),
    perTurnMs: m("perTurnMs"),
    undo25FilesMs: m("undoMs"),
    spawnsPerTurn: 0,
  };
}

module.exports = { benchThreadsJournal, benchChangeTracking };
