#!/usr/bin/env node
/*
 * Runs the legacy plain-Node checks: every scripts/*-check.js, one after
 * another. A package retires a check by porting it to test/ and deleting the
 * script; nothing here needs editing.
 *
 * Skipped (run by hand): checks that drive a browser through playwright-core,
 * and real-*-check.js, which needs real agents installed.
 *
 *   node scripts/legacy-tests.js            all
 *   node scripts/legacy-tests.js pool v2    only checks whose name contains a filter
 */
"use strict";
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const filters = process.argv.slice(2);
const all = fs.readdirSync(__dirname).filter((f) => f.endsWith("-check.js")).sort();
const manual = (f) =>
  f.startsWith("real-") || /require\(["']playwright-core["']\)/.test(fs.readFileSync(path.join(__dirname, f), "utf8"));
const run = all.filter((f) => !manual(f) && (!filters.length || filters.some((x) => f.includes(x))));

let failed = 0;
const started = Date.now();
for (const f of run) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, f)], {
    cwd: path.join(__dirname, ".."),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  if (r.status === 0) {
    console.log(`pass  ${f} (${secs}s)`);
  } else {
    failed++;
    console.log(`FAIL  ${f} (${secs}s, exit ${r.status ?? r.signal})`);
    process.stdout.write(r.stdout ?? "");
    process.stdout.write(r.stderr ?? "");
  }
}
const skipped = all.filter(manual);
console.log(
  `\nlegacy checks: ${run.length - failed}/${run.length} passed in ${((Date.now() - started) / 1000).toFixed(1)}s` +
    (skipped.length ? `; manual, not run: ${skipped.join(", ")}` : ""),
);
process.exit(failed ? 1 : 0);
