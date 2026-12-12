#!/usr/bin/env node
/*
 * Shipwreck bench: measures the real modules (bundled with esbuild) and
 * prints one JSON document.
 *
 *   npm run bench                         markdown, store, threads, bundles, ACP launch
 *   npm run bench -- --repo               also snapshot cost on a 50k-file repo (slow)
 *   npm run bench -- --repo-files 5000    smaller repo for a quick look
 *   npm run bench -- --repo-dir <path>    snapshot cost on an existing Git checkout
 *   npm run bench -- --out bench/x.json   also write the JSON to a file
 *
 * Every section measures code paths as they ship; nothing here re-implements
 * product logic. Numbers are milliseconds unless the key says otherwise.
 */
"use strict";
const cp = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-bench-"));
const storage = require("./bench-storage");
const round = (n) => Math.round(n * 100) / 100;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const now = () => performance.now();

/** Bundles one module for plain Node and returns a loader that yields a fresh copy each call. */
function bundle(name, contents, platform = "node", alias = {}) {
  const outfile = path.join(tmp, `${name}.cjs`);
  esbuild.buildSync({
    stdin: { contents, resolveDir: root, loader: "ts" },
    bundle: true,
    platform,
    format: "cjs",
    target: "node20",
    outfile,
    logLevel: "error",
    alias: { vscode: path.join(__dirname, "vscode-shim.js"), ...alias },
  });
  return () => {
    delete require.cache[require.resolve(outfile)];
    return require(outfile);
  };
}

/* ---------- browser globals for webview modules ---------- */

/* The webview store only listens for host messages; a stand-in window is enough. */
function installWebviewGlobals() {
  globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  globalThis.acquireVsCodeApi = () => ({ postMessage() {}, getState() {}, setState() {} });
}

/* DOMPurify needs a real DOM; DOM emulators in Node are slower than the
   webview by orders of magnitude and leak, so sanitizing is left out of the
   markdown numbers and must be measured in the webview itself. */
function passthroughSanitizer() {
  const file = path.join(tmp, "dompurify-passthrough.cjs");
  fs.writeFileSync(file, "module.exports = function DOMPurify() { return { sanitize: (html) => html, addHook() {} }; };\n");
  return file;
}

/* ---------- markdown streaming ---------- */

function markdownCorpus() {
  const code = fs.readFileSync(path.join(root, "webview/components/Composer.tsx"), "utf8").split("\n").slice(0, 400).join("\n");
  let doc = "";
  for (let i = 0; i < 8; i++) {
    doc += `Paragraph ${i}: the agent explains what it changed in \`src/file${i}.ts\` and why, with **bold** and a [link](https://example.com).\n\n- item one\n- item two with \`code\`\n\n`;
  }
  doc += "```tsx\n" + code + "\n```\n\n";
  for (let i = 0; i < 6; i++) doc += `Closing paragraph ${i} with more words about the change and next steps for the reader.\n\n`;
  return doc;
}

function benchMarkdown() {
  const load = bundle("markdown", 'export { renderMarkdownBlocks } from "./webview/markdown";', "browser", { dompurify: passthroughSanitizer() });
  const doc = markdownCorpus();
  const out = { docKB: round(doc.length / 1024), sanitize: "excluded (DOM-bound)" };
  for (const chunk of [24, 80]) {
    const runs = [];
    for (let r = 0; r < 3; r++) {
      // A fresh module per run, so its block caches start empty as in a new webview.
      const { renderMarkdownBlocks } = load();
      let total = 0, max = 0, over16 = 0, renders = 0;
      for (let n = chunk; n < doc.length + chunk; n += chunk) {
        const t = now();
        renderMarkdownBlocks(doc.slice(0, n), "files");
        const d = now() - t;
        total += d;
        renders++;
        if (d > max) max = d;
        if (d > 16) over16++;
      }
      runs.push({ total, max, over16, renders });
    }
    const best = runs.find((x) => x.total === median(runs.map((y) => y.total)));
    out[`chunk${chunk}`] = {
      renders: best.renders,
      totalMs: round(best.total),
      perRenderMs: round(best.total / best.renders),
      maxRenderMs: round(best.max),
      rendersOver16ms: best.over16,
    };
  }
  return out;
}

/* ---------- webview store apply cost ---------- */

function benchStore() {
  const load = bundle("store", 'export { handleHostMessage, getState, subscribe } from "./webview/store";', "browser");
  const out = {};
  for (const size of [100, 2000]) {
    const runs = [];
    for (let r = 0; r < 3; r++) {
      const store = load();
      let notified = 0;
      store.subscribe(() => notified++);
      const entries = [];
      for (let i = 0; i < size; i++) {
        entries.push(i % 2 === 0
          ? { id: `u${i}`, kind: "user", ts: i, parts: [{ type: "text", text: "please fix the failing test ".repeat(4) }] }
          : { id: `a${i}`, kind: "agent", ts: i, parts: [{ type: "text", text: "Done. ".repeat(60) }] });
      }
      store.handleHostMessage({ type: "entriesReplace", sessionId: "s", entries });
      store.handleHostMessage({ type: "entryUpsert", sessionId: "s", entry: { id: "stream", kind: "agent", ts: size, parts: [{ type: "text", text: "" }], streaming: true } });
      const t = now();
      for (let c = 0; c < 1000; c++) {
        store.handleHostMessage({ type: "entryAppend", sessionId: "s", entryId: "stream", partIndex: 0, text: "chunk of streamed text. " });
      }
      const d = now() - t;
      if (store.getState().entries.at(-1).parts[0].text.length !== 24000) throw new Error("store bench: appends were lost");
      runs.push({ d, notified });
    }
    const ms = median(runs.map((x) => x.d));
    out[`entries${size}`] = { chunks: 1000, totalMs: round(ms), perChunkUs: round(ms), rendering: "excluded (store only)" };
  }
  return out;
}

/* ---------- engine transcript reduce ---------- */

/* 10,000 streamed chunks into a 2,000-entry transcript: the engine reducer
   (target < 20 ms total) next to the 0.1.x SessionModel on the same stream. */
function benchEngine() {
  const { Transcript } = bundle("engine", 'export { Transcript } from "./src/engine/transcript";')();
  const { SessionModel } = bundle("sessionmodel", 'export { SessionModel } from "./src/sessionModel";')();
  const size = 2000;
  const chunks = 10000;
  const text = "chunk of streamed text. ";
  const stored = [];
  for (let i = 0; i < size; i++) {
    stored.push(i % 2 === 0
      ? { key: `user_message:u${i}`, kind: "user_message", messageId: `u${i}`, ts: i, parts: [{ type: "text", text: "please fix the failing test ".repeat(4) }] }
      : { key: `agent_message:a${i}`, kind: "agent_message", messageId: `a${i}`, ts: i, parts: [{ type: "text", text: "Done. ".repeat(60) }] });
  }
  const engineRuns = [];
  for (let r = 0; r < 5; r++) {
    const tr = new Transcript({ now: () => 0, entries: stored });
    const t = now();
    for (let c = 0; c < chunks; c++) {
      tr.apply({ t: "message.chunk", sessionId: "s", kind: "agent", messageId: "stream", block: { type: "text", text } });
    }
    engineRuns.push(now() - t);
    if (tr.entries.at(-1).parts[0].text.length !== text.length * chunks) throw new Error("engine bench: chunks were lost");
  }
  const legacyRuns = [];
  for (let r = 0; r < 3; r++) {
    const m = new SessionModel();
    const meta = { sessionId: "s", agentId: "a", cwd: "/" };
    for (let i = 0; i < size; i++) {
      const kind = i % 2 === 0 ? "user_message_chunk" : "agent_message_chunk";
      m.applyUpdate({ sessionId: "s", update: { sessionUpdate: kind, messageId: `m${i}`, content: { type: "text", text: "x" } } }, meta);
    }
    const t = now();
    for (let c = 0; c < chunks; c++) {
      m.applyUpdate({ sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "stream", content: { type: "text", text } } }, meta);
    }
    legacyRuns.push(now() - t);
  }
  const ms = median(engineRuns);
  return {
    entries2000: {
      chunks,
      totalMs: round(ms),
      perChunkUs: round((ms * 1000) / chunks),
      targetMs: 20,
      legacySessionModelMs: round(median(legacyRuns)),
    },
  };
}

/* ---------- thread flush / load ---------- */

function transcript(turns) {
  const e = [];
  const body = "x".repeat(20000);
  for (let t = 0; t < turns; t++) {
    e.push({ id: `u${t}`, kind: "user", ts: t, parts: [{ type: "text", text: "please fix ".repeat(20) }] });
    e.push({ id: `a${t}`, kind: "agent", ts: t, parts: [{ type: "text", text: "ok ".repeat(700) }] });
    for (let k = 0; k < 5; k++) {
      e.push({ id: `t${t}-${k}`, kind: "tool", ts: t, tool: { toolCallId: `t${t}-${k}`, kind: "edit", status: "completed", content: [{ type: "diff", path: "/x/a.ts", oldText: body, newText: body + "y" }] } });
    }
    if (t % 25 === 0) e.push({ id: `i${t}`, kind: "user", ts: t, parts: [{ type: "image", mimeType: "image/png", data: "A".repeat(400000) }] });
  }
  return e;
}

async function benchThreads() {
  const { ThreadStore } = bundle("threads", 'export { ThreadStore } from "./src/threads/store";')();
  const out = {};
  for (const turns of [50, 200, 500]) {
    const dir = path.join(tmp, `threads-${turns}`);
    const entries = transcript(turns);
    const meta = { id: `t${turns}`, title: "bench", createdAt: 1, updatedAt: 1, agents: ["a"], backing: [] };
    const store = new ThreadStore(dir);
    store.put(meta, entries);
    let t = now();
    await store.flush();
    const flushMs = now() - t;
    // A second flush after one more turn: today every flush rewrites the whole thread.
    entries.push({ id: "extra", kind: "user", ts: 0, parts: [{ type: "text", text: "one more" }] });
    store.setEntries(meta.id, entries);
    t = now();
    await store.flush();
    const reflushMs = now() - t;
    const fresh = new ThreadStore(dir);
    await fresh.load();
    t = now();
    const loaded = await fresh.entriesOf(meta.id);
    const loadMs = now() - t;
    if (loaded.length !== entries.length) throw new Error("threads bench: load lost entries");
    const file = fs.readdirSync(path.join(dir, "threads")).find((f) => f.endsWith(".json"));
    out[`turns${turns}`] = {
      entries: entries.length,
      fileMiB: round(fs.statSync(path.join(dir, "threads", file)).size / 1048576),
      flushMs: round(flushMs),
      flushAfterOneTurnMs: round(reflushMs),
      loadMs: round(loadMs),
    };
  }
  return out;
}

/* ---------- snapshot per turn on a large repo (--repo) ---------- */

function makeRepo(dir, n) {
  const marker = path.join(dir, ".bench-ready");
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8") === String(n)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  for (let i = 0; i < n; i++) {
    const d = path.join(dir, "src", `d${Math.floor(i / 400)}`, `s${Math.floor(i / 20) % 20}`);
    if (i % 20 === 0) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `f${i}.ts`), `// file ${i}\n` + `export const v${i} = ${i};\n`.repeat(40));
  }
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\ndist/\n.bench-ready\n");
  for (let i = 0; i < 5000; i++) {
    const d = path.join(dir, "node_modules", `p${Math.floor(i / 50)}`);
    if (i % 50 === 0) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `m${i}.js`), "module.exports=1;\n");
  }
  const g = (args) => cp.execFileSync("git", args, { cwd: dir, stdio: "pipe", maxBuffer: 1 << 28 });
  g(["init", "-q"]);
  g(["-c", "user.email=bench@invalid", "-c", "user.name=bench", "-c", "commit.gpgsign=false", "add", "-A"]);
  g(["-c", "user.email=bench@invalid", "-c", "user.name=bench", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"]);
  fs.writeFileSync(marker, String(n));
  return true;
}

async function benchSnapshots(files, existing) {
  const repo = existing ? path.resolve(existing) : path.join(os.tmpdir(), `shipwreck-bench-repo-${files}`);
  let t = now();
  const built = existing ? false : makeRepo(repo, files);
  const repoSetupMs = now() - t;
  const { Snapshotter } = bundle("snapshots", 'export { Snapshotter } from "./src/snapshots";')();
  const snap = new Snapshotter(path.join(tmp, "snapstore"), async () => "git");
  const time = async (fn) => {
    const s = now();
    const r = await fn();
    return [r, round(now() - s)];
  };
  const [s1, firstTakeMs] = await time(() => snap.take(repo));
  const [s2, steadyTakeMs] = await time(() => snap.take(repo));
  const tracked = cp.execFileSync("git", ["ls-files", "-z"], { cwd: repo, maxBuffer: 1 << 28 }).toString().split("\0").filter(Boolean);
  const edited = [];
  for (let i = 0; i < 20; i++) {
    const f = tracked[(i * 2477) % tracked.length];
    edited.push(f);
    fs.appendFileSync(path.join(repo, f), `// edit ${i}\n`);
  }
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(repo, `new${i}.ts`), "export {}\n");
  try {
    const [s3, takeAfterEditsMs] = await time(() => snap.take(repo));
    if (!s1 || !s2 || !s3) throw new Error("snapshot bench: take returned nothing");
    const [changes, diffMs] = await time(() => snap.diff(s2, s3));
    const [, read20Ms] = await time(async () => {
      for (const f of edited) await snap.read(s2, f);
    });
    return {
      files: tracked.length,
      repoSetupMs: built ? round(repoSetupMs) : "reused",
      firstTakeMs,
      steadyTakeMs,
      takeAfter20EditsAnd5NewMs: takeAfterEditsMs,
      diffMs,
      changedFiles: changes.length,
      read20FilesMs: read20Ms,
      perTurnMs: round(steadyTakeMs + takeAfterEditsMs + diffMs),
    };
  } finally {
    cp.execFileSync("git", ["checkout", "--", "."], { cwd: repo });
    for (let i = 0; i < 5; i++) fs.rmSync(path.join(repo, `new${i}.ts`), { force: true });
  }
}

/* ---------- IDE MCP server per session ---------- */

/** Resident memory of a process in MiB, or undefined where it cannot be read. */
function rssMiB(pid) {
  try {
    if (process.platform === "win32") {
      const row = cp.execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
      const kb = Number(/"([\d.,\s]+) K"/.exec(row)?.[1].replace(/[.,\s]/g, ""));
      return Number.isFinite(kb) ? round(kb / 1024) : undefined;
    }
    return round(Number(cp.execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) / 1024);
  } catch {
    return undefined;
  }
}

/*
 * What an agent session pays to reach the editor's tools: 0.1.2 spawns the
 * stdio bridge for every session (`node ideBridge.js` → local socket); 0.2.0
 * hands HTTP-capable agents a URL on the window's one HTTP server. Measured
 * from "session starts" to the first tools/list answer. The hung-tool row
 * runs the real 10 s budget against a provider that never answers.
 */
async function benchIde() {
  const load = bundle(
    "ide",
    [
      'export { IdeToolsServer } from "./src/ide/server";',
      'export { McpDispatcher } from "./src/ide/protocol";',
      'export { McpHttpServer } from "./src/ide/server/http";',
    ].join("\n"),
  );
  const { IdeToolsServer, McpDispatcher, McpHttpServer } = load();
  const bridge = path.join(tmp, "ideBridge.js");
  esbuild.buildSync({ entryPoints: [path.join(root, "src/ideBridge.ts")], bundle: true, platform: "node", format: "cjs", target: "node20", outfile: bridge, logLevel: "error" });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const runs = 5;

  // 0.1.2: one bridge process per session.
  const legacy = new IdeToolsServer(bridge, "bench");
  const stdioMs = [];
  const stdioRss = [];
  for (let i = 0; i < runs; i++) {
    const spec = legacy.mcpServer();
    const t = now();
    const child = cp.spawn(spec.command, spec.args, {
      env: { ...process.env, ...Object.fromEntries(spec.env.map((e) => [e.name, e.value])) },
      stdio: ["pipe", "pipe", "ignore"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.stdin.write(JSON.stringify(list) + "\n");
    });
    stdioMs.push(now() - t);
    stdioRss.push(rssMiB(child.pid));
    child.stdin.end();
    await new Promise((r) => child.once("exit", r));
  }
  legacy.dispose();

  // 0.2.0: one HTTP server per window; a session is a URL.
  const hung = { name: "hung", description: "", inputSchema: { type: "object" }, run: () => new Promise(() => undefined) };
  const dispatcher = new McpDispatcher(() => [hung], { name: "bench", version: "0", instructions: "" });
  const server = new McpHttpServer(dispatcher);
  const bindStart = now();
  await server.start();
  const bindMs = now() - bindStart;
  const httpMs = [];
  for (let i = 0; i < runs; i++) {
    const spec = server.spec(`session-${i}`);
    const t = now();
    const res = await fetch(spec.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Connection: "close", ...Object.fromEntries(spec.headers.map((h) => [h.name, h.value])) },
      body: JSON.stringify(list),
    });
    await res.json();
    httpMs.push(now() - t);
  }
  const t = now();
  const res = await fetch(server.spec("hung").url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${server.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hung", arguments: {} } }),
  });
  const hungAnswer = await res.json();
  const hungMs = now() - t;
  server.dispose();
  const rss = stdioRss.filter((x) => x !== undefined);

  return {
    perSession: {
      before: { transport: "stdio bridge (0.1.2)", processesSpawned: 1, firstToolsListMs: round(median(stdioMs)), bridgeRssMiB: rss.length ? median(rss) : "unavailable" },
      after: { transport: "http (HTTP-capable agents)", processesSpawned: 0, firstToolsListMs: round(median(httpMs)), bridgeRssMiB: 0 },
      oneTimeHttpBindMs: round(bindMs),
    },
    hungToolCall: { budgetMs: 10000, errorAfterMs: round(hungMs), isError: hungAnswer.result?.isError === true },
  };
}

/* ---------- host -> webview fan-out ---------- */

/* What the host posts when one view joins while others are open, and when a
   reply streams into one thread while other views show other threads. The
   0.1.x controller answers a joining view's "ready" with a full snapshot to
   every view; the view hub sends one init to the view that said hello. */
async function benchHost() {
  const VIEWS = 4;
  const agents = Array.from({ length: 46 }, (_, i) => ({
    id: `agent-${i}`, name: `Agent ${i}`, description: "An agent that speaks the Agent Client Protocol.",
    version: "1.0.0", source: "registry", installed: i < 3, installKind: "npx",
  }));
  const kb = (posts) => round(posts.reduce((n, p) => n + p.bytes, 0) / 1024);
  const settle = () => new Promise((r) => setTimeout(r, 30));

  // 0.1.x controller, four bound views; the last one (re)loads and says "ready".
  const { ChatController } = bundle("legacy-host", 'export { ChatController } from "./src/chatProvider";')();
  const dir = fs.mkdtempSync(path.join(tmp, "host-"));
  const state = new Map();
  const context = {
    globalState: { get: (k, d) => (state.has(k) ? state.get(k) : d), update: async (k, v) => void state.set(k, v), keys: () => [...state.keys()] },
    globalStorageUri: { fsPath: dir },
    extensionPath: root,
    subscriptions: [],
  };
  const installer = { descriptors: () => agents, launchSpec: async () => { throw new Error("bench starts no agent"); } };
  const legacy = new ChatController(context, {}, installer);
  await legacy.init();
  let posts = [];
  const handlers = [];
  for (let i = 0; i < VIEWS; i++) {
    legacy.bind({
      postMessage: async (m) => posts.push({ view: i, type: m.type, bytes: JSON.stringify(m).length }) > 0,
      onDidReceiveMessage: (cb) => ((handlers[i] = cb), { dispose() {} }),
    });
  }
  await settle();
  posts = [];
  handlers[VIEWS - 1]({ type: "ready" });
  await settle();
  const legacyJoin = posts.filter((p) => p.type === "snapshot");
  legacy.dispose();

  // View hub: three views joined, the fourth says hello.
  const { ViewHub, initialGlobalState, noThreadState } = bundle(
    "view-hub",
    'export { ViewHub } from "./src/host/viewHub"; export { initialGlobalState, noThreadState } from "./src/host/hostState";',
  )();
  const global = initialGlobalState();
  global.agents = { list: agents, activeAgentId: agents[0].id };
  const entries = [{ key: "agent_message:m", ts: 0, kind: "agent_message", messageId: "m", parts: [{ type: "text", text: "" }] }];
  const source = { state: () => ({ ...global, ...noThreadState() }), tail: () => ({ entries, hasMore: false }) };
  const clock = { now: () => 0, setTimeout: () => ({ dispose() {} }) };
  const hub = new ViewHub(source, () => undefined, clock);
  posts = [];
  const ids = [];
  for (let i = 0; i < VIEWS; i++) {
    ids.push(hub.add({ post: async (m) => posts.push({ view: i, type: m.type, bytes: JSON.stringify(m).length }) > 0 }, { kind: i ? "panel" : "sidebar", threadId: i < 2 ? "t1" : "t2" }));
  }
  for (let i = 0; i < VIEWS - 1; i++) await hub.receive(ids[i], { type: "hello", protocol: 2, viewId: ids[i] });
  posts = [];
  await hub.receive(ids[VIEWS - 1], { type: "hello", protocol: 2, viewId: ids[VIEWS - 1] });
  const hubJoin = posts.filter((p) => p.type === "init");

  // 1,000 streamed chunks into t1 within one frame.
  posts = [];
  for (let c = 0; c < 1000; c++) hub.ops("t1", [{ op: "append", key: "agent_message:m", part: 0, text: "chunk of streamed text. " }]);
  hub.flush();
  const streamed = posts.filter((p) => p.type === "tx.ops");
  hub.dispose();

  return {
    views: VIEWS,
    agents: agents.length,
    joinOneView: {
      legacy: { fullStatePosts: legacyJoin.length, kb: kb(legacyJoin) },
      viewHub: { fullStatePosts: hubJoin.length, kb: kb(hubJoin) },
      target: { fullStatePosts: 1 },
    },
    stream1000ChunksOneThread: {
      viewHub: {
        posts: streamed.length,
        postsToViewsOnOtherThreads: streamed.filter((p) => p.view >= 2).length,
        kb: kb(streamed),
      },
      target: { postsPerBoundViewPerFrame: 1, postsToViewsOnOtherThreads: 0 },
    },
  };
}

/* ---------- bundle sizes ---------- */

async function benchBundles() {
  const { configs } = require(path.join(root, "esbuild.js"));
  const c = configs({ production: true });
  const outdir = path.join(tmp, "dist");
  const sizes = {};
  for (const [name, cfg] of Object.entries(c)) {
    const opts = { ...cfg, absWorkingDir: root, metafile: true, write: true, logLevel: "error" };
    if (opts.outfile) opts.outfile = path.join(outdir, path.basename(opts.outfile));
    if (opts.outdir) opts.outdir = outdir;
    const r = await esbuild.build(opts);
    for (const [file, o] of Object.entries(r.metafile.outputs)) {
      if (file.endsWith(".map") || file.endsWith(".json")) continue;
      const key = path.basename(file);
      const top = {};
      for (const [input, i] of Object.entries(o.inputs)) {
        const m = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(input);
        const pkg = m ? m[1].replace(/\\/g, "/") : input.startsWith("src") || input.startsWith("webview") ? "(own code)" : "(other)";
        top[pkg] = (top[pkg] ?? 0) + i.bytesInOutput;
      }
      const largest = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([pkg, bytes]) => ({ pkg, kb: round(bytes / 1024) }));
      sizes[key] = { kb: round(o.bytes / 1024), bundle: name, largest };
    }
  }
  return sizes;
}

/* ---------- agent launch (agents package; the measurement lives in test/agents/bench.ts) ---------- */

function benchAgents() {
  const load = bundle("agents-bench", 'export { benchAgentLaunch } from "./test/agents/bench";');
  return load().benchAgentLaunch({ root });
}

/* ---------- main ---------- */

function stage(name, fn) {
  process.stderr.write(`bench: ${name}\n`);
  return fn();
}

(async () => {
  installWebviewGlobals();
  const result = {
    version: require(path.join(root, "package.json")).version,
    sdk: JSON.parse(fs.readFileSync(path.join(root, "node_modules/@agentclientprotocol/sdk/package.json"), "utf8")).version,
    date: new Date().toISOString(),
    env: { node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model.trim(), cpus: os.cpus().length },
    markdownStreaming: stage("markdown", benchMarkdown),
    storeApply1000Chunks: stage("store", benchStore),
    engineReduce10000Chunks: stage("engine", benchEngine),
    threads: await stage("threads", benchThreads),
    threadsJournal: await stage("journal", () => storage.benchThreadsJournal({ bundle, tmp, round, median, now })),
    snapshotPerTurn: flag("--repo") || option("--repo-files") || option("--repo-dir")
      ? await stage("snapshots", () => benchSnapshots(Number(option("--repo-files") ?? 50000), option("--repo-dir")))
      : { skipped: "pass --repo (50k files), --repo-files N or --repo-dir PATH" },
    agentLaunch: await stage("agent launch", benchAgents),
    changeTracking: flag("--repo") || option("--repo-files") || option("--repo-dir")
      ? await stage("tracker", () => {
          const files = Number(option("--repo-files") ?? 50000);
          const repo = option("--repo-dir") ? path.resolve(option("--repo-dir")) : path.join(os.tmpdir(), `shipwreck-bench-repo-${files}`);
          if (!option("--repo-dir")) makeRepo(repo, files);
          return storage.benchChangeTracking({ bundle, tmp, round, median, now }, repo);
        })
      : { skipped: "pass --repo (50k files), --repo-files N or --repo-dir PATH" },
    ideMcp: await stage("ide", benchIde),
    host: await stage("host", benchHost),
    bundles: await stage("bundles", benchBundles),
    acpLaunch: await stage("acp", () => require("./bench-acp").benchAcpLaunch({ bundle, root, median, round })),
  };
  const json = JSON.stringify(result, null, 2);
  console.log(json);
  const out = option("--out");
  if (out) fs.writeFileSync(path.resolve(root, out), json + "\n");
  fs.rmSync(tmp, { recursive: true, force: true });
  // Bundled modules may leave timers behind; the result is complete.
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
