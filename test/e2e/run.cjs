#!/usr/bin/env node
/*
 * End-to-end check in a real VS Code: downloads VS Code (cached in
 * .vscode-test/), loads the built extension from this folder, and runs
 * suite.cjs inside the extension host.
 *
 *   npm run build && node test/e2e/run.cjs
 *
 * CI runs it under xvfb on Linux. It opens a VS Code window, so it is meant
 * for CI and headless machines, not a desktop someone is using.
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runTests } = require("@vscode/test-electron");

async function main() {
  const root = path.resolve(__dirname, "..", "..");
  if (!fs.existsSync(path.join(root, "dist", "extension.js"))) throw new Error("dist/extension.js is missing: run npm run build first");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-e2e-"));
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "hello.txt"), "hello\n");
  try {
    await runTests({
      version: process.env.VSCODE_E2E_VERSION || "stable",
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, "suite.cjs"),
      launchArgs: [workspace, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--user-data-dir", path.join(tmp, "user")],
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Exit explicitly: helper processes VS Code leaves behind would keep this one alive.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
