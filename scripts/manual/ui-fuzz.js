"use strict";
/*
 * Webview fuzz in a real browser: streams random Markdown (fences, raw HTML,
 * lists, links) and random tool calls into preview/harness.html through host
 * messages, then checks that the page threw nothing, that no raw HTML from
 * the stream became live markup, and that the window of mounted rows stays
 * bounded.
 *
 *   PW_CHROME=<path to chrome> node scripts/manual/ui-fuzz.js [seed] [rounds]
 *
 * Needs `npm run build` first. Without PW_CHROME it skips.
 */
const assert = require("assert/strict");
const path = require("path");

const CHROME = process.env.PW_CHROME;
if (!CHROME) {
  console.log("skip: set PW_CHROME to a Chrome or Chromium executable");
  process.exit(0);
}
const { chromium } = require("playwright-core");

const seed = Number(process.argv[2] ?? Date.now() % 100000);
const rounds = Number(process.argv[3] ?? 40);

/* Small deterministic PRNG, so a failing seed can be replayed. */
let state = seed || 1;
const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (a) => a[Math.floor(rand() * a.length)];

const PIECES = [
  "Some **bold** text and `src/app.ts:12`. ",
  "\n\n",
  "```ts\nconst a = 1;\n",
  "```\n",
  "- item\n- [ ] task\n",
  "<img src=x onerror=window.__pwned=1>",
  "<script>window.__pwned=1</script>",
  "[x](javascript:window.__pwned=1)",
  "| a | b |\n|---|---|\n| 1 | 2 |\n",
  "> quote\n",
  "# Heading\n",
  "[ref][r]\n\n[r]: https://example.com\n",
  "<kbd>",
  "<code>",
  "<img src=https&#58;//e.invalid/p.png x=",
  "<a href=#raw>",
];

/*
 * Runs in the page: live markup under `.messages` that could run or load. While streaming, the
 * streaming message's last block (its escape-only tail) is also checked for any raw tag at all;
 * the blocks before it are sanitized and may keep harmless tags such as <kbd>.
 */
function findLive(streaming) {
  const messages = document.querySelector(".messages");
  const rows = messages.querySelectorAll(".row-wrap");
  const blocks = streaming && rows.length ? rows[rows.length - 1].querySelectorAll(".md .mdb") : [];
  const tail = blocks[blocks.length - 1];
  const raw = new Set(tail ? tail.querySelectorAll("kbd, a[href='#raw']") : []);
  return [...messages.querySelectorAll("*")]
    .filter(
      (el) =>
        el.tagName === "SCRIPT" ||
        raw.has(el) ||
        (el.tagName === "IMG" && !/^data:/i.test(el.getAttribute("src") ?? "")) ||
        [...el.attributes].some((a) => /^on/i.test(a.name)) ||
        /^\s*javascript:/i.test(el.getAttribute("href") ?? ""),
    )
    .map((el) => el.outerHTML.slice(0, 80));
}

function chunks(text) {
  const out = [];
  for (let i = 0; i < text.length; ) {
    const n = 1 + Math.floor(rand() * 40);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME });
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
    await page.goto("file:///" + path.resolve(__dirname, "../../preview/harness.html").replace(/\\/g, "/") + "#home");
    await page.waitForSelector(".composer textarea");
    await page.waitForFunction(() => !!window.__snapshot);

    const send = (msgs) => page.evaluate((msgs) => msgs.forEach((data) => window.dispatchEvent(new MessageEvent("message", { data }))), msgs);
    const sessionId = await page.evaluate(() => window.__session?.sessionId ?? "s");
    await send([{ type: "entriesReplace", sessionId, entries: [] }]);

    let n = 0;
    for (let r = 0; r < rounds; r++) {
      const id = `fz${r}`;
      const user = { id: `${id}u`, kind: "user", ts: Date.now(), parts: [{ type: "text", text: `question ${r}` }] };
      await send([{ type: "entryUpsert", sessionId, entry: user }]);
      if (rand() < 0.3) {
        const status = pick(["pending", "in_progress", "completed", "failed"]);
        await send([
          {
            type: "entryUpsert",
            sessionId,
            entry: { id: `${id}t`, kind: "tool", ts: Date.now(), tool: { toolCallId: `${id}t`, title: pick(["Read a.ts", "<b>x</b>", "`npm test`"]), kind: "read", status } },
          },
        ]);
      }
      const text = Array.from({ length: 4 + Math.floor(rand() * 10) }, () => pick(PIECES)).join("");
      await send([{ type: "entryUpsert", sessionId, entry: { id, kind: "agent", ts: Date.now(), parts: [{ type: "text", text: "" }], streaming: true } }]);
      const batch = chunks(text).map((t) => ({ type: "entryAppend", sessionId, entryId: id, partIndex: 0, text: t }));
      for (let i = 0; i < batch.length; i += 8) {
        await send(batch.slice(i, i + 8));
        if (rand() < 0.3) await page.waitForTimeout(16);
        // The streaming tail is not sanitized: check it while it streams, not only once final.
        assert.deepEqual(await page.evaluate(findLive, true), [], `live markup while streaming (seed ${seed})`);
      }
      await send([{ type: "entryUpsert", sessionId, entry: { id, kind: "agent", ts: Date.now(), parts: [{ type: "text", text }], streaming: false } }]);
      n += 2;
    }
    await page.waitForTimeout(300);

    const live = await page.evaluate(findLive, false);
    const report = await page.evaluate(() => ({
      pwned: !!window.__pwned,
      rows: document.querySelector(".messages").querySelectorAll(".row-wrap").length,
    }));
    assert.deepEqual(errors, [], `page errors (seed ${seed})`);
    assert.equal(report.pwned, false, `stream ran script (seed ${seed})`);
    assert.deepEqual(live, [], `live markup from the stream (seed ${seed})`);
    assert.ok(report.rows < n, `all ${n} rows mounted; the list should window them (seed ${seed})`);
    console.log(`ok: ${rounds} rounds, seed ${seed}, ${report.rows} of ${n}+ rows mounted`);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
