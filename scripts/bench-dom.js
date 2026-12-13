#!/usr/bin/env node
/*
 * Shipwreck DOM bench: the webview bundle as it ships, rendered by headless
 * Chromium (Playwright). Where `npm run bench` stops at the store, this
 * measures React rendering, style, layout and paint.
 *
 *   node scripts/bench-dom.js                 500 turns, 15 KB streamed reply
 *   node scripts/bench-dom.js --turns 200     a shorter thread
 *   node scripts/bench-dom.js --out x.json    also write the JSON to a file
 *
 * Scenarios:
 *   firstRender   init with the whole thread until the frame after it is painted
 *   stream        a 15 KB reply in ~50-byte chunks, one chunk per frame, as the host batches
 *   threadsToggle open the threads list and come back to the chat, 5 times
 *
 * Per frame it records script time (message handling, store flush and React
 * render) and the whole frame (plus style, layout and paint). React commits
 * and the components each commit rendered are counted through the DevTools
 * hook, which works with the production build. Numbers are milliseconds.
 */
"use strict";
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");
const { configs } = require("../esbuild.js");

const root = path.resolve(__dirname, "..");
const argv = process.argv.slice(2);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const TURNS = Number(option("--turns") ?? 500);
const REPLY_BYTES = 15 * 1024;
const CHUNK = 50;

const round = (n) => Math.round(n * 100) / 100;
const quantile = (xs, q) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/* ---------- the thread ---------- */

const CODE = [
  "```ts",
  "export function parse(input: string): Token[] {",
  "  const out: Token[] = [];",
  "  for (let i = 0; i < input.length; i++) {",
  "    const c = input[i];",
  "    if (c === ' ') continue;",
  "    out.push({ kind: classify(c), at: i });",
  "  }",
  "  return out;",
  "}",
  "```",
].join("\n");

function turn(i) {
  const ts = 1_700_000_000_000 + i * 60_000;
  return [
    { key: `user_message:u${i}`, kind: "user_message", messageId: `u${i}`, ts, parts: [{ type: "text", text: `Please fix the failing test in \`parser.ts\` (${i}).` }] },
    { key: `agent_thought:t${i}`, kind: "agent_thought", messageId: `t${i}`, ts, parts: [{ type: "text", text: "Looking at the parser and its tests first. ".repeat(6) }] },
    {
      key: `tool_call:r${i}`, kind: "tool_call", toolCallId: `r${i}`, ts, title: "Read src/parser.ts", toolKind: "read", status: "completed",
      locations: [{ path: "/w/src/parser.ts", line: 10 }], content: [{ type: "content", part: { type: "text", text: CODE } }], canCancel: false,
    },
    {
      key: `tool_call:x${i}`, kind: "tool_call", toolCallId: `x${i}`, ts, title: "npm test", toolKind: "execute", status: "completed",
      content: [{ type: "content", part: { type: "text", text: "PASS test/parser.test.ts\n  12 passed" } }], canCancel: false,
    },
    {
      key: `agent_message:a${i}`, kind: "agent_message", messageId: `a${i}`, ts,
      parts: [{ type: "text", text: `The tokenizer skipped spaces but kept tabs, so **column numbers** drifted.\n\n${CODE}\n\n- Fixed \`classify\`\n- Added a test for tabs\n\nAll tests pass now.` }],
    },
  ];
}

function reply() {
  const para = "Here is what changed and why it matters for the parser and its callers. ";
  const blocks = [];
  let n = 0;
  while (n < REPLY_BYTES) {
    const b = blocks.length % 3 === 2 ? CODE : `${para.repeat(3)}\n\n- one \`item\`\n- two **items**`;
    blocks.push(b);
    n += b.length + 2;
  }
  return blocks.join("\n\n").slice(0, REPLY_BYTES);
}

const thread = (id, i) => ({ id, title: `Thread ${i}`, workspace: "/w", createdAt: i, updatedAt: i, agents: ["a"], backing: [], preview: "Please fix the failing test" });

function hostState(running) {
  return {
    connection: { agentId: "a", status: "connected", authMethods: [] },
    agents: { list: [{ id: "a", name: "Agent", installed: true, source: "custom" }], activeAgentId: "a" },
    threads: { list: Array.from({ length: 200 }, (_, i) => thread(i === 0 ? "t" : `t${i}`, i)), activeThreadId: "t", scope: "workspace", importFromAgents: false, nativeSessions: [] },
    session: { threadId: "t", sessionId: "s", agentId: "a", cwd: "/w", state: running ? "running" : "idle", configOptions: [], commands: [], createdAt: 1 },
    models: [], activity: [], workspace: { folders: [{ path: "/w", name: "w" }] }, prefs: { values: {}, showCost: false },
    caps: null, queue: [], background: null, editor: { enabled: true },
  };
}

/* ---------- page ---------- */

/* Runs before the bundle: the VS Code API stand-in and the React DevTools hook. */
const PRELUDE = `
window.__posted = [];
window.acquireVsCodeApi = () => ({ postMessage: (m) => window.__posted.push(m), getState: () => undefined, setState: () => {} });
window.__commits = [];
const PERFORMED_WORK = 1;
const nameOf = (t) => (t && (t.displayName || t.name)) || (t && t.type && (t.type.displayName || t.type.name)) || (t && t.render && (t.render.displayName || t.render.name)) || "";
function count(f, rendered) {
  // A fiber rendered in this commit when it is new or did work; a subtree whose
  // child list is the previous one bailed out and is not walked.
  for (let c = f.child; c; c = c.sibling) {
    const fresh = !c.alternate;
    if (typeof c.type !== "string" && c.type && (fresh || (c.flags & PERFORMED_WORK))) {
      const n = nameOf(c.type);
      if (n) rendered[n] = (rendered[n] || 0) + 1;
    }
    if (fresh || c.child !== c.alternate.child) count(c, rendered);
  }
}
window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  isDisabled: false, supportsFiber: true, renderers: new Map(),
  inject(r) { this.renderers.set(1, r); return 1; },
  onCommitFiberRoot(_id, root) {
    const rendered = {};
    count(root.current, rendered);
    window.__commits.push({ at: performance.now(), rendered });
  },
  onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, checkDCE() {},
};
`;

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<link rel="stylesheet" href="styles.css"><style>body{--vscode-font-family:sans-serif;--vscode-font-size:13px;--vscode-foreground:#ccc;--vscode-editor-background:#1e1e1e}</style>
<script>${PRELUDE}</script></head>
<body data-view-id="bench"><div id="root"></div><script type="module" src="main.webview.js"></script></body></html>`;

function build(dir) {
  const c = configs({ production: true }).webview;
  // keepNames: component names for the commit counts; otherwise as shipped.
  esbuild.buildSync({ ...c, outdir: dir, keepNames: true, sourcemap: false, logLevel: "error", absWorkingDir: root });
  fs.writeFileSync(path.join(dir, "index.html"), html);
}

function serve(dir) {
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" };
  const server = http.createServer((req, res) => {
    const file = path.join(dir, path.normalize(decodeURIComponent(new URL(req.url, "http://x").pathname)).replace(/^[/\\]+/, "") || "index.html");
    if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/* ---------- in-page drivers (serialized into the page) ---------- */

/* Sends messages synchronously, then waits for the store's frame and for paint. */
function inPageFrame(msgs) {
  return new Promise((resolve) => {
    const c0 = window.__commits.length;
    const t0 = performance.now();
    for (const data of msgs) window.dispatchEvent(new MessageEvent("message", { data }));
    const dispatch = performance.now() - t0;
    // Registered after the store's frame callback, so the store has flushed and React has rendered.
    requestAnimationFrame((frameStart) => {
      const script = dispatch + (performance.now() - frameStart);
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        // A task queued from a frame callback runs after that frame's style, layout and paint.
        const frame = dispatch + (performance.now() - frameStart);
        resolve({ script, frame, commits: window.__commits.slice(c0).map((c) => c.rendered) });
      };
      ch.port2.postMessage(0);
    });
  });
}

async function run() {
  const { chromium } = require("playwright");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-benchdom-"));
  build(dir);
  const server = await serve(dir);
  const browser = await chromium.launch({ headless: true });
  const out = { turns: TURNS, entries: TURNS * 5, replyBytes: REPLY_BYTES, chunkBytes: CHUNK };
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
    await page.waitForFunction(() => window.__posted.some((m) => m.type === "hello"));
    await page.evaluate(`window.__frame = ${inPageFrame.toString()}`);
    const frame = (msgs) => page.evaluate((m) => window.__frame(m), msgs);
    const composerTop = () => page.evaluate(() => Math.round(document.querySelector(".composer")?.getBoundingClientRect().top ?? -1));

    const entries = [];
    for (let i = 0; i < TURNS; i++) entries.push(...turn(i));
    const first = await frame([{ type: "init", protocol: 2, viewId: "bench", seq: 1, state: hostState(false), tx: { threadId: "t", rev: 1, entries, hasMore: false } }]);
    // Rows measured by the ResizeObserver re-render once more; let that settle.
    const settle = await frame([]);
    out.firstRender = {
      scriptMs: round(first.script),
      frameMs: round(first.frame),
      commits: first.commits.length + settle.commits.length,
      rowsRendered: sum([...first.commits, ...settle.commits].map((r) => r.Row ?? 0)),
      mountedRows: await page.evaluate(() => document.querySelectorAll(".row-wrap").length),
    };
    const tops = { idle: await composerTop() };

    // A new turn, then the reply streamed into it.
    let rev = 2;
    let seq = 2;
    await frame([
      { type: "state.patch", seq: seq++, slice: "session", value: hostState(true).session },
      { type: "tx.ops", threadId: "t", rev: rev++, ops: [
        { op: "upsert", entry: { key: "user_message:new", kind: "user_message", messageId: "new", ts: Date.now(), parts: [{ type: "text", text: "Explain the change." }] } },
        { op: "upsert", entry: { key: "agent_message:new", kind: "agent_message", messageId: "new", ts: Date.now(), parts: [{ type: "text", text: "" }] } },
      ] },
    ]);
    const text = reply();
    // Renderer main-thread time over the whole stream, so work React defers to a later task counts too.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const busy = async () => {
      const { metrics } = await cdp.send("Performance.getMetrics");
      const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
      return { task: m.TaskDuration * 1000, script: m.ScriptDuration * 1000, layout: m.LayoutDuration * 1000, style: m.RecalcStyleDuration * 1000 };
    };
    const b0 = await busy();
    const frames = [];
    for (let at = 0; at < text.length; at += CHUNK) {
      frames.push(await frame([{ type: "tx.ops", threadId: "t", rev: rev++, ops: [{ op: "append", key: "agent_message:new", part: 0, text: text.slice(at, at + CHUNK) }] }]));
    }
    const b1 = await busy();
    tops.streaming = await composerTop();
    const scripts = frames.map((f) => f.script);
    const whole = frames.map((f) => f.frame);
    const commits = frames.flatMap((f) => f.commits);
    const byComponent = {};
    for (const c of commits) for (const [k, v] of Object.entries(c)) byComponent[k] = (byComponent[k] ?? 0) + v;
    out.stream = {
      chunks: frames.length,
      scriptMs: { median: round(quantile(scripts, 0.5)), p95: round(quantile(scripts, 0.95)), max: round(Math.max(...scripts)), total: round(sum(scripts)) },
      frameMs: { median: round(quantile(whole, 0.5)), p95: round(quantile(whole, 0.95)), max: round(Math.max(...whole)) },
      framesOver16ms: whole.filter((x) => x > 16).length,
      // Includes the bench's own per-chunk round trip to the page, the same in every run.
      mainThreadPerChunkMs: Object.fromEntries(Object.keys(b0).map((k) => [k, round((b1[k] - b0[k]) / frames.length)])),
      commits: commits.length,
      rendersPerChunk: Object.fromEntries(
        Object.entries(byComponent).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [k, round(v / frames.length)]),
      ),
    };
    await frame([{ type: "state.patch", seq: seq++, slice: "session", value: hostState(false).session }]);
    await frame([]);
    tops.done = await composerTop();

    // Threads list and back.
    const open = [];
    const back = [];
    for (let i = 0; i < 5; i++) {
      const o = await frame([{ type: "ui", action: "openHistory" }]);
      await page.waitForSelector(".thread-row, .threads-list, [role=listbox]", { timeout: 5000 }).catch(() => {});
      await frame([]);
      open.push(o.frame);
      const b = await frame([{ type: "ui", action: "closeView" }]);
      const b2 = await frame([]);
      back.push({ frame: b.frame + b2.frame, commits: b.commits.length + b2.commits.length, rows: sum([...b.commits, ...b2.commits].map((r) => r.Row ?? 0)) });
      tops[`back${i}`] = await composerTop();
    }
    out.threadsToggle = {
      openFrameMs: { median: round(quantile(open.slice(1), 0.5)), first: round(open[0]) },
      backToChatMs: { median: round(quantile(back.map((b) => b.frame), 0.5)) },
      backCommits: back[back.length - 1].commits,
      backRowsRendered: back[back.length - 1].rows,
      scrolledToEnd: await page.evaluate(() => {
        const el = document.querySelector(".messages");
        return el ? el.scrollHeight - el.scrollTop - el.clientHeight < 60 : false;
      }),
    };
    out.composerTop = tops;
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const json = JSON.stringify(out, null, 2);
  console.log(json);
  const file = option("--out");
  if (file) fs.writeFileSync(path.resolve(file), json + "\n");
}

if (require.main === module) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { build, serve, turn, hostState, reply, inPageFrame };
