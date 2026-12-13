#!/usr/bin/env node
/*
 * Shipwreck bench: measures the real modules (bundled with esbuild) and
 * prints one JSON document.
 *
 *   npm run bench                         markdown, store, engine, threads, agents, IDE, host, heap, bundles, ACP,
 *                                         webview startup in headless Chromium (scripts/bench-webview.js)
 *   npm run bench -- --repo               also change tracking on a 50k-file repo (slow)
 *   npm run bench -- --repo-files 5000    smaller repo for a quick look
 *   npm run bench -- --repo-dir <path>    change tracking on an existing Git checkout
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
    alias: { vscode: path.join(root, "test", "vscode-fake.ts"), ...alias },
  });
  return () => {
    delete require.cache[require.resolve(outfile)];
    return require(outfile);
  };
}

/* ---------- browser globals for webview modules ---------- */

/* The webview store listens for host messages and reads its view id from the page. */
function installWebviewGlobals() {
  globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
  globalThis.document = { body: { dataset: { viewId: "bench" } } };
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
  const load = bundle("store", 'export { handleHostMessage, getState, subscribe, flush, peekEntry } from "./webview/store";', "browser");
  const state = {
    connection: { agentId: "a", status: "connected", authMethods: [] },
    agents: { list: [], activeAgentId: "a" },
    threads: { list: [], scope: "workspace", importFromAgents: false, nativeSessions: [] },
    session: null, models: [], activity: [], workspace: null, prefs: { values: {}, showCost: false },
    caps: null, queue: [], background: null, editor: { enabled: true },
  };
  const text = "chunk of streamed text. ";
  const out = {};
  for (const size of [100, 2000]) {
    const runs = [];
    for (let r = 0; r < 3; r++) {
      const store = load();
      const entries = [];
      for (let i = 0; i < size; i++) {
        entries.push(i % 2 === 0
          ? { key: `user_message:u${i}`, kind: "user_message", messageId: `u${i}`, ts: i, parts: [{ type: "text", text: "please fix the failing test ".repeat(4) }] }
          : { key: `agent_message:a${i}`, kind: "agent_message", messageId: `a${i}`, ts: i, parts: [{ type: "text", text: "Done. ".repeat(60) }] });
      }
      entries.push({ key: "agent_message:stream", kind: "agent_message", messageId: "stream", ts: size, parts: [{ type: "text", text: "" }] });
      store.handleHostMessage({ type: "init", protocol: 2, viewId: "bench", seq: 1, state, tx: { threadId: "t", rev: 1, entries, hasMore: false } });
      store.flush();
      const t = now();
      for (let c = 0; c < 1000; c++) {
        store.handleHostMessage({ type: "tx.ops", threadId: "t", rev: 2 + c, ops: [{ op: "append", key: "agent_message:stream", part: 0, text }] });
      }
      store.flush();
      const d = now() - t;
      if (store.peekEntry("agent_message:stream").parts[0].text.length !== text.length * 1000) throw new Error("store bench: appends were lost");
      runs.push(d);
    }
    const ms = median(runs);
    out[`entries${size}`] = { chunks: 1000, totalMs: round(ms), perChunkUs: round(ms), rendering: "excluded (store only)" };
  }
  return out;
}

/* ---------- engine transcript reduce ---------- */

/* 10,000 streamed chunks into a 2,000-entry transcript through the engine
   reducer (target < 20 ms total). */
function benchEngine() {
  const { Transcript } = bundle("engine", 'export { Transcript } from "./src/engine/transcript";')();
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
  const ms = median(engineRuns);
  return {
    entries2000: {
      chunks,
      totalMs: round(ms),
      perChunkUs: round((ms * 1000) / chunks),
      targetMs: 20,
    },
  };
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
 * What an agent session pays to reach the editor's tools: the stdio bridge
 * (`node ideBridge.js` → local socket, one process per session; 0.1.2 used it
 * for every agent) next to a URL on the window's one HTTP server. Measured
 * from "session starts" to the first tools/list answer. The hung-tool row
 * runs the real 10 s budget against a provider that never answers.
 */
async function benchIde() {
  const load = bundle(
    "ide",
    [
      'export { McpStdioServer } from "./src/ide/server/stdio";',
      'export { McpDispatcher } from "./src/ide/protocol";',
      'export { McpHttpServer } from "./src/ide/server/http";',
    ].join("\n"),
  );
  const { McpStdioServer, McpDispatcher, McpHttpServer } = load();
  const bridge = path.join(tmp, "ideBridge.js");
  esbuild.buildSync({ entryPoints: [path.join(root, "src/ideBridge.ts")], bundle: true, platform: "node", format: "cjs", target: "node20", outfile: bridge, logLevel: "error" });
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const runs = 5;

  // stdio (agents without MCP over HTTP, and what 0.1.2 did for every agent): one bridge process per session.
  const hung = { name: "hung", description: "", inputSchema: { type: "object" }, run: () => new Promise(() => undefined) };
  const dispatcher = new McpDispatcher(() => [hung], { name: "bench", version: "0", instructions: "" });
  const stdio = new McpStdioServer(dispatcher, { bridgePath: bridge });
  await stdio.start();
  const stdioMs = [];
  const stdioRss = [];
  for (let i = 0; i < runs; i++) {
    const spec = stdio.spec(`stdio-${i}`);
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
  stdio.dispose();

  // HTTP: one server per window; a session is a URL.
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
      stdio: { transport: "stdio bridge (agents without MCP over HTTP; every agent in 0.1.2)", processesSpawned: 1, firstToolsListMs: round(median(stdioMs)), bridgeRssMiB: rss.length ? median(rss) : "unavailable" },
      http: { transport: "http (HTTP-capable agents)", processesSpawned: 0, firstToolsListMs: round(median(httpMs)), bridgeRssMiB: 0 },
      oneTimeHttpBindMs: round(bindMs),
    },
    hungToolCall: { budgetMs: 10000, errorAfterMs: round(hungMs), isError: hungAnswer.result?.isError === true },
  };
}

/* ---------- host -> webview fan-out ---------- */

/* What the host posts when one view joins while others are open, and when a
   reply streams into one thread while other views show other threads. The
   view hub sends one init to the view that said hello (0.1.2 sent a full
   snapshot to every view; see bench/baseline-0.1.2.json). */
async function benchHost() {
  const VIEWS = 4;
  const agents = Array.from({ length: 46 }, (_, i) => ({
    id: `agent-${i}`, name: `Agent ${i}`, description: "An agent that speaks the Agent Client Protocol.",
    version: "1.0.0", source: "registry", installed: i < 3, installKind: "npx",
  }));
  const kb = (posts) => round(posts.reduce((n, p) => n + p.bytes, 0) / 1024);
  const settle = () => new Promise((r) => setTimeout(r, 30));

  let posts = [];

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

/* ---------- long-session heap (the extension host under vitest; the workload lives in test/host/memory.test.ts) ---------- */

function benchLongSessionHeap() {
  const file = path.join(tmp, "heap.json");
  const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
  const r = cp.spawnSync(process.execPath, [vitest, "run", "test/host/memory.test.ts"], {
    cwd: root,
    env: { ...process.env, SHIPWRECK_MEM_BENCH: file },
    encoding: "utf8",
  });
  if (!fs.existsSync(file)) return { error: (r.stderr || r.stdout || "no result").slice(-2000) };
  return { growthAfterWarmRoundMiB: JSON.parse(fs.readFileSync(file, "utf8")), note: "heap left after each further round; chats keep their transcripts in memory" };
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
    threadsJournal: await stage("journal", () => storage.benchThreadsJournal({ bundle, tmp, round, median, now })),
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
    longSessionHeap: stage("long-session heap", benchLongSessionHeap),
    bundles: await stage("bundles", benchBundles),
    acpLaunch: await stage("acp", () => require("./bench-acp").benchAcpLaunch({ bundle, root, median, round })),
    webviewStartup: await stage("webview startup", () =>
      require("./bench-webview").benchWebviewStartup().catch((e) => ({ skipped: `headless Chromium unavailable: ${e.message.split("\n")[0]}` })),
    ),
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
