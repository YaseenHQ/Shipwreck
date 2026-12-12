#!/usr/bin/env node
/*
 * Bundle size budget, run after `npm run build`.
 *
 *   node scripts/check-size.js            report; warn when over budget
 *   node scripts/check-size.js --strict   exit 1 when over budget
 *
 * The webview entry is measured alone: its lazy chunks load on first use.
 * dist/acp.js (the ACP SDK and both schema versions) loads when the first
 * agent starts, so it is kept out of dist/extension.js, which loads at activation.
 */
"use strict";
const fs = require("fs");
const path = require("path");

const BUDGET_KB = {
  "dist/extension.js": 350,
  "dist/acp.js": 300,
  "dist/main.webview.js": 450,
};

const strict = process.argv.includes("--strict");
const root = path.join(__dirname, "..");
let over = 0;
for (const [file, budget] of Object.entries(BUDGET_KB)) {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) {
    console.error(`missing ${file}: run npm run build first`);
    process.exit(1);
  }
  const kb = fs.statSync(p).size / 1024;
  const ok = kb <= budget;
  if (!ok) over++;
  const line = `${ok ? "ok  " : "OVER"}  ${file}  ${kb.toFixed(1)} KB (budget ${budget} KB)`;
  if (ok) console.log(line);
  else if (strict) console.error(line);
  else console.log(`::warning::${line}`);
}
process.exit(strict && over ? 1 : 0);
