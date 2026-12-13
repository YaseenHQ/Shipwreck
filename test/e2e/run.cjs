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
 *
 * The chat checks talk to the fake agent (test/fakes/fake-agent.mjs), set up
 * as a custom agent in the user settings. It plays the hard case: it ignores
 * the end of its input and keeps a child process of its own. Both carry this
 * run's tag on their command lines, so after the window closes the run fails
 * if either is still alive.
 */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runTests } = require("@vscode/test-electron");
const { agentsTagged } = require("./procs.cjs");

async function main() {
  const root = path.resolve(__dirname, "..", "..");
  if (!fs.existsSync(path.join(root, "dist", "extension.js"))) throw new Error("dist/extension.js is missing: run npm run build first");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-e2e-"));
  const workspace = path.join(tmp, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "hello.txt"), "hello\n");
  const tag = `--e2e-run=${path.basename(tmp)}`;
  writeSettings(path.join(tmp, "user"), {
    "shipwreck.customAgents": [{ name: "Fake", command: process.execPath, args: [path.join(root, "test", "fakes", "fake-agent.mjs"), "--ignore-eof", "--grandchild", tag] }],
    "shipwreck.defaultAgent": "Fake",
    "shipwreck.prewarm": false,
    "shipwreck.notifications": "off",
  });
  try {
    await runTests({
      version: process.env.VSCODE_E2E_VERSION || "stable",
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, "suite.cjs"),
      extensionTestsEnv: { SHIPWRECK_E2E_TAG: tag },
      launchArgs: [workspace, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--user-data-dir", path.join(tmp, "user")],
    });
    const left = await settled(() => agentsTagged(tag));
    if (left.length) throw new Error(`agent processes outlived the window: ${left.join(", ")}`);
    console.log("  ok  no agent process outlives the window");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeSettings(userDir, settings) {
  const dir = path.join(userDir, "User");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2));
}

/** Poll `list` for up to five seconds (shutdown and the watchdog take a moment); the last answer. */
async function settled(list) {
  let left = list();
  for (let i = 0; i < 50 && left.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
    left = list();
  }
  return left;
}

// Exit explicitly: helper processes VS Code leaves behind would keep this one alive.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
