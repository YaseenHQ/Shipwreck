/*
 * Runs inside a real VS Code extension host (see run.cjs). A thrown error
 * fails the run; each check logs one line.
 */
"use strict";
const assert = require("node:assert/strict");
const path = require("path");
const vscode = require("vscode");
const { agentsTagged } = require("./procs.cjs");

const step = async (name, fn) => {
  await fn();
  console.log(`  ok  ${name}`);
};

/** Poll `check` (which throws until it holds) for up to `ms`. */
const until = async (check, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (err) {
      if (Date.now() > end) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
};

const textOf = (e) => (e.parts ?? []).map((p) => (p.type === "text" ? p.text : "")).join("");
/** The transcript as `kind: text` lines, the way the chat reads top to bottom. */
const lines = (api, threadId) =>
  api.entries(threadId).flatMap((e) => {
    if (e.kind === "user_message") return [`user: ${textOf(e)}`];
    if (e.kind === "agent_message") return [`agent: ${textOf(e)}`];
    if (e.kind === "marker" || e.kind === "notice") return [`note: ${e.text}`];
    if (e.kind === "permission") return [`permission: ${e.outcome ? e.outcome.outcome : "pending"}`];
    return [];
  });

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

  await chat(ext.exports?.testApi);
}

/** A whole chat with the fake agent in the sidebar chat view, driven through the messages its webview posts. */
async function chat(api) {
  assert.ok(api, "the extension exposes no test API under the test runner");
  let seq = 0;
  const sidebar = () => api.views().find((v) => v.kind === "sidebar");
  const viewId = () => sidebar().viewId;
  const threadId = () => sidebar()?.threadId;
  const send = (msg) => api.send(viewId(), msg);
  const prompt = (text) => send({ type: "sendPrompt", text, attachments: [], requestId: `e2e-${++seq}` });
  const sessionState = () => api.state(threadId()).session?.state;
  const idle = () => until(() => assert.equal(sessionState(), "idle"));

  await step("the sidebar chat view joins the host", async () => {
    await vscode.commands.executeCommand("shipwreck.openChat");
    await until(() => assert.ok(sidebar()?.joined, "no sidebar view has joined"));
  });

  await step("a first prompt starts the fake agent and its reply lands in its own turn", async () => {
    await prompt("echo first reply");
    await until(() => assert.deepEqual(lines(api, threadId()), ["user: echo first reply", "agent: first reply"]));
    await idle();
  });

  await step("the agent and its own child process are running (what the after-close check looks for)", async () => {
    const tag = process.env.SHIPWRECK_E2E_TAG;
    assert.ok(tag, "run.cjs passes the run tag");
    if (process.platform === "linux") await until(() => assert.equal(agentsTagged(tag).length, 2));
  });

  await step("a prompt sent while a turn runs is queued, not sent", async () => {
    await prompt("wait_for_cancel");
    await until(() => assert.equal(sessionState(), "running"));
    await send({ type: "queue.add", threadId: threadId(), text: "echo after stop" });
    await until(() => assert.deepEqual(api.state(threadId()).queue.map((q) => q.text), ["echo after stop"]));
    assert.deepEqual(lines(api, threadId()), ["user: echo first reply", "agent: first reply", "user: wait_for_cancel"]);
  });

  await step("Stop ends the running turn with a Stopped. marker, then the queued prompt goes out", async () => {
    await send({ type: "cancel" });
    await until(() =>
      assert.deepEqual(lines(api, threadId()), [
        "user: echo first reply",
        "agent: first reply",
        "user: wait_for_cancel",
        "note: Stopped.",
        "user: echo after stop",
        "agent: after stop",
      ]),
    );
    await idle();
    assert.deepEqual(api.state(threadId()).queue, []);
  });

  await step("the threads list shows the chat, titled after its first prompt", async () => {
    const list = api.state(threadId()).threads.list;
    const t = list.find((x) => x.id === threadId());
    assert.ok(t, "the chat is not in the threads list");
    assert.equal(t.title, "echo first reply");
  });

  await step("the chat view's badge counts the chat while it waits for a permission answer", async () => {
    assert.equal(api.badge(), 0);
    await prompt("permission");
    await until(() => assert.equal(api.badge(), 1));
    const card = api.entries(threadId()).find((e) => e.kind === "permission" && !e.outcome);
    assert.ok(card, "no pending permission card");
    await send({ type: "permissionResponse", entryId: card.key, optionId: "yes" });
    await until(() => assert.equal(api.badge(), 0));
    await until(() => assert.equal(lines(api, threadId()).at(-1), "agent: permission:yes"));
    await idle();
  });
}

module.exports = { run };
