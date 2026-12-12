/*
 * Runs inside a real VS Code extension host (see run.cjs). A thrown error
 * fails the run; each check logs one line.
 */
"use strict";
const assert = require("node:assert/strict");
const path = require("path");
const vscode = require("vscode");

const step = async (name, fn) => {
  await fn();
  console.log(`  ok  ${name}`);
};

const acpLoaded = () => Object.keys(require.cache).some((k) => k.endsWith(path.join("dist", "acp.js")));

async function run() {
  const ext = vscode.extensions.getExtension("yaseen.shipwreck");

  await step("the extension activates", async () => {
    assert.ok(ext, "yaseen.shipwreck is not loaded");
    await ext.activate();
    assert.equal(ext.isActive, true);
  });

  await step("activation leaves the ACP layer unloaded", () => {
    assert.equal(acpLoaded(), false, "dist/acp.js was loaded at activation");
  });

  await step("its commands are registered, and the old Sessions view's are gone", async () => {
    const all = new Set(await vscode.commands.getCommands(true));
    for (const c of ["shipwreck.openChat", "shipwreck.newChatTab", "shipwreck.openThreadInTab", "shipwreck.restartThread", "shipwreck.stopAgents"]) {
      assert.ok(all.has(c), `${c} is not registered`);
    }
    assert.deepEqual([...all].filter((c) => c.startsWith("shipwreck.sessions.")), []);
  });

  await step("the chat view opens", async () => {
    await vscode.commands.executeCommand("shipwreck.openChat");
  });

  await step("New Chat in Editor Tab opens a chat tab", async () => {
    await vscode.commands.executeCommand("shipwreck.newChatTab");
    const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => String(t.input?.viewType ?? "").includes("shipwreck.chatPanel"));
    for (let i = 0; i < 50 && !tabs().length; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(tabs().length, 1);
  });

  await step("the ACP layer loads on demand and offers the launcher", async () => {
    const m = await import(path.join(ext.extensionPath, "dist", "acp.js"));
    assert.equal(typeof (m.createAgentLauncher ?? m.default?.createAgentLauncher), "function");
  });

  await step("Stop All Agents runs with no agent started", async () => {
    await vscode.commands.executeCommand("shipwreck.stopAgents");
  });
}

module.exports = { run };
