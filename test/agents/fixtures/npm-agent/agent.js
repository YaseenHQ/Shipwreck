#!/usr/bin/env node
// Answers `initialize` with the path of the file that ran, so tests can tell which copy started.
"use strict";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      const result = {
        protocolVersion: 1,
        agentCapabilities: {},
        authMethods: [],
        agentInfo: { name: "fixture", version: "1.0.0" },
        _meta: { entry: __filename, argv: process.argv.slice(2), flag: process.env.FIXTURE_FLAG ?? null },
      };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
