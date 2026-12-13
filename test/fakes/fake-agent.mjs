#!/usr/bin/env node
/**
 * The in-memory fake agent served over stdio, for the one spawning
 * lifecycle test, the bench and protocol test kits.
 *
 *   node test/fakes/fake-agent.mjs [--versions=1,2] [--ignore-eof] [--grandchild]
 *
 * --ignore-eof   keep running after stdin ends (an agent that ignores the
 *                shutdown signal)
 * --grandchild   start a long-lived child process (given this process's
 *                arguments) and print its pid to stderr as `grandchild <pid>`
 *
 * fakeAgent.ts is bundled once per source version into
 * node_modules/.cache (SDK left external), so no TypeScript loader is needed.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];

async function loadFake() {
  const src = path.join(here, "fakeAgent.ts");
  const stamp = Math.floor(fs.statSync(src).mtimeMs).toString(36);
  const dir = path.join(root, "node_modules", ".cache", "shipwreck-fake-agent");
  const out = path.join(dir, `fakeAgent-${stamp}.mjs`);
  if (!fs.existsSync(out)) {
    const { build } = await import("esbuild");
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${out}.${process.pid}.tmp`;
    await build({ entryPoints: [src], bundle: true, format: "esm", platform: "node", packages: "external", outfile: tmp, logLevel: "silent" });
    fs.renameSync(tmp, out);
  }
  return import(pathToFileURL(out).href);
}

const { fakeAgent } = await loadFake();
const acp = await import("@agentclientprotocol/sdk");

if (flag("grandchild")) {
  // The agent's own arguments ride along, so a run can find its grandchildren by them.
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], { stdio: "ignore" });
  process.stderr.write(`grandchild ${child.pid}\n`);
}
if (flag("ignore-eof")) setInterval(() => {}, 1000);

const versions = (value("versions") ?? "1,2").split(",").map(Number);
const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
fakeAgent({ versions }).connect(stream);
