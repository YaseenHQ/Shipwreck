#!/usr/bin/env node
/*
 * Webview startup in headless Chromium.
 *
 *   node scripts/bench-webview.js               print JSON
 *   node scripts/bench-webview.js --runs 15     more runs per case
 *   node scripts/bench-webview.js --latency 0   per-request delay in ms (default 4)
 *
 * Builds the webview as it ships (esbuild.js, production), serves it over a
 * local HTTP server with the page the host writes (src/host/html.ts), stubs
 * acquireVsCodeApi and answers `hello` with the `init` the view hub sends.
 * Webview resources come through VS Code's resource loader, which costs each
 * request a few milliseconds; --latency models that.
 *
 * Measured per case (median of runs, fresh browser context each run):
 *   firstPaintMs        first-contentful-paint
 *   readyMs             the chat is in the DOM (empty state, or the last entry)
 *   shownMs             the frame that paints it has run
 *   scriptMs            main-thread script evaluation + compile before ready (CDP)
 *   jsKbBeforeReady     JS bytes fetched before ready
 *   cssKb               stylesheet bytes
 *   requestsBeforeReady requests made before ready
 *   initKb              size of the host's init message
 *   highlightedMs       (restored) every code block highlighted
 *   jsKbToHighlight     (restored) JS bytes fetched by then
 */
"use strict";
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const round = (n) => Math.round(n * 100) / 100;

function loadTs(tmp, name, contents) {
  const outfile = path.join(tmp, `${name}.cjs`);
  esbuild.buildSync({
    stdin: { contents, resolveDir: root, loader: "ts" },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outfile,
    logLevel: "error",
    alias: { vscode: path.join(root, "test", "vscode-fake.ts") },
  });
  return require(outfile);
}

/* A restored chat: prompts, replies with markdown and code, tool calls. */
function entries(n) {
  const code = fs.readFileSync(path.join(root, "webview/store.ts"), "utf8").split("\n").slice(0, 30).join("\n");
  const out = [];
  for (let i = 0; i < n; i++) {
    const ts = 1_700_000_000_000 + i * 1000;
    if (i % 3 === 0) {
      out.push({ key: `user_message:u${i}`, ts, kind: "user_message", messageId: `u${i}`, parts: [{ type: "text", text: `Please look at step ${i} and fix the failing test.` }] });
    } else if (i % 3 === 1) {
      out.push({
        key: `tool_call:t${i}`, ts, kind: "tool_call", toolCallId: `t${i}`, title: `Read webview/store.ts`, toolKind: "read",
        status: "completed", locations: [{ path: "/repo/webview/store.ts" }], content: [], canCancel: false,
      });
    } else {
      const text =
        `## Step ${i}\n\nI looked at \`webview/store.ts\` and found the cause. The **reducer** drops the last chunk when:\n\n` +
        `- the message is final\n- the previous block was a list\n\n` + "```ts\n" + code + "\n```\n\nThat should fix it.";
      out.push({ key: `agent_message:a${i}`, ts, kind: "agent_message", messageId: `a${i}`, parts: [{ type: "text", text }] });
    }
  }
  return out;
}

function initMessages(tmp) {
  const { ViewHub, initialGlobalState, noThreadState } = loadTs(
    tmp,
    "hub",
    'export { ViewHub } from "./src/host/viewHub"; export { initialGlobalState, noThreadState } from "./src/host/hostState";',
  );
  const agent = { id: "agent-0", name: "Agent", description: "An ACP agent.", version: "1.0.0", source: "registry", installed: true, installKind: "npx" };
  const make = async (tail) => {
    const global = initialGlobalState();
    global.agents = { list: [agent], activeAgentId: agent.id };
    global.connection = { agentId: agent.id, status: "connected", authMethods: [] };
    const source = { state: () => ({ ...global, ...noThreadState() }), tail: () => ({ entries: tail, hasMore: false }) };
    const clock = { now: () => 0, setTimeout: () => ({ dispose() {} }) };
    const hub = new ViewHub(source, () => undefined, clock);
    let init;
    const id = hub.add({ post: async (m) => ((init = m), true) }, { kind: "sidebar", threadId: tail.length ? "t1" : undefined });
    await hub.receive(id, { type: "hello", protocol: 2, viewId: id });
    hub.dispose();
    return init;
  };
  return { make };
}

async function build(outdir) {
  const { configs } = require(path.join(root, "esbuild.js"));
  const cfg = configs({ production: true }).webview;
  await esbuild.build({ ...cfg, absWorkingDir: root, outdir, sourcemap: false, logLevel: "error" });
}

function serve(dir, pageFor, latency) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = () => {
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end(pageFor(url.searchParams.get("case")));
      }
      const file = path.join(dir, path.normalize(url.pathname).replace(/^[/\\]+/, ""));
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        return res.end();
      }
      const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".ttf") ? "font/ttf" : "application/octet-stream";
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(fs.readFileSync(file));
    };
    if (latency > 0) setTimeout(send, latency);
    else send();
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

async function runCase(browser, base, name, init, ready, highlighted) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  // Stamp the first mutation at which each condition holds, inside the page.
  await page.addInitScript(
    ([readySel, hl]) => {
      const marks = (window.__marks = {});
      const check = () => {
        if (marks.ready === undefined && document.querySelector(readySel)) {
          marks.ready = performance.now();
          // The frame that shows it: after its rAF callbacks, style, layout and paint.
          requestAnimationFrame(() => setTimeout(() => (marks.shown = performance.now()), 0));
        }
        if (hl && marks.highlighted === undefined && !document.querySelector("code[data-hl]") && document.querySelector("code .hljs-keyword"))
          marks.highlighted = performance.now();
      };
      new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true });
    },
    [ready, !!highlighted],
  );
  await page.addInitScript((initMsg) => {
    window.acquireVsCodeApi = () => ({
      postMessage(m) {
        if (m && m.type === "hello") {
          const msg = { ...initMsg, viewId: m.viewId };
          setTimeout(() => window.dispatchEvent(new MessageEvent("message", { data: msg })), 0);
        }
      },
      getState() {},
      setState() {},
    });
  }, init);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Performance.enable");
  await page.goto(`${base}/?case=${name}`, { waitUntil: "commit" });
  await page.waitForFunction(
    () => window.__marks.shown !== undefined && performance.getEntriesByName("first-contentful-paint").length,
    null,
    { timeout: 30000 },
  );
  const { ready: readyMs, shown: shownMs } = await page.evaluate(() => window.__marks);
  const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
  let highlightedMs = NaN;
  let jsKbToHighlight = NaN;
  if (highlighted) {
    await page.waitForFunction(() => window.__marks.highlighted !== undefined, null, { timeout: 30000 });
    highlightedMs = await page.evaluate(() => window.__marks.highlighted);
    jsKbToHighlight = await page.evaluate(
      (at) =>
        performance
          .getEntriesByType("resource")
          .filter((e) => e.name.endsWith(".js") && e.startTime <= at)
          .reduce((n, e) => n + e.encodedBodySize, 0) / 1024,
      highlightedMs,
    );
  }
  const res = await page.evaluate((at) => {
    const paint = performance.getEntriesByName("first-contentful-paint")[0];
    const r = performance
      .getEntriesByType("resource")
      .filter((e) => e.startTime <= at)
      .map((e) => ({ name: e.name, size: e.encodedBodySize }));
    return { fcp: paint ? paint.startTime : NaN, r };
  }, readyMs);
  await ctx.close();
  const js = res.r.filter((e) => e.name.endsWith(".js"));
  return {
    firstPaintMs: res.fcp,
    readyMs,
    shownMs,
    scriptMs: (m.ScriptDuration ?? 0) * 1000,
    jsKbBeforeReady: js.reduce((n, e) => n + e.size, 0) / 1024,
    requestsBeforeReady: res.r.length,
    cssKb: res.r.filter((e) => e.name.endsWith(".css")).reduce((n, e) => n + e.size, 0) / 1024,
    highlightedMs,
    jsKbToHighlight,
  };
}

async function benchWebviewStartup({ runs = 9, latency = 4 } = {}) {
  const { chromium } = require("playwright");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-bench-webview-"));
  const dist = path.join(tmp, "dist");
  await build(dist);
  const { webviewHtml } = loadTs(tmp, "html", 'export { webviewHtml } from "./src/host/html";');
  const { make } = initMessages(tmp);
  const cases = {
    empty: { init: await make([]), ready: ".empty-session" },
    restored50: { init: await make(entries(50)), ready: '[data-key="agent_message:a47"]', highlighted: true },
  };
  const page = (name) =>
    webviewHtml({
      cspSource: "http://127.0.0.1:*",
      scriptUri: "/dist/main.webview.js",
      styleUri: "/dist/styles.css",
      viewId: "bench",
      nonce: "0123456789abcdef0123456789abcdef",
    }).replace('data-view-id="bench"', `data-view-id="bench" data-case="${name}"`);
  const server = await serve(tmp, page, latency);
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  const out = { latencyMsPerRequest: latency, runs };
  try {
    for (const [name, c] of Object.entries(cases)) {
      await runCase(browser, base, name, c.init, c.ready, c.highlighted); // warm the disk cache and the browser
      const rs = [];
      for (let i = 0; i < runs; i++) rs.push(await runCase(browser, base, name, c.init, c.ready, c.highlighted));
      const pick = (k) => round(median(rs.map((r) => r[k])));
      out[name] = {
        firstPaintMs: pick("firstPaintMs"),
        readyMs: pick("readyMs"),
        shownMs: pick("shownMs"),
        scriptMs: pick("scriptMs"),
        jsKbBeforeReady: pick("jsKbBeforeReady"),
        requestsBeforeReady: pick("requestsBeforeReady"),
        cssKb: pick("cssKb"),
        initKb: round(JSON.stringify(c.init).length / 1024),
        ...(c.highlighted ? { highlightedMs: pick("highlightedMs"), jsKbToHighlight: pick("jsKbToHighlight") } : {}),
      };
    }
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

module.exports = { benchWebviewStartup };

if (require.main === module) {
  const argv = process.argv.slice(2);
  const opt = (n, d) => (argv.includes(n) ? Number(argv[argv.indexOf(n) + 1]) : d);
  benchWebviewStartup({ runs: opt("--runs", 9), latency: opt("--latency", 4) })
    .then((r) => {
      console.log(JSON.stringify(r, null, 2));
      process.exit(0);
    })
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
