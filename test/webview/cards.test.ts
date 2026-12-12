// @vitest-environment happy-dom
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Entry } from "../../src/protocol/domain";
import { loadStore } from "./env";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const permission: Entry = {
  key: "p1",
  ts: 1,
  kind: "permission",
  requestId: "rq",
  title: "Run tests",
  subject: { type: "command", command: "npm test", cwd: "/w" },
  options: [
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ],
};

const tool = (status: "cancelled" | "paused" | "in_progress", canCancel = false): Entry => ({
  key: `t-${status}`,
  ts: 2,
  kind: "tool_call",
  toolCallId: `tc-${status}`,
  title: `Build (${status})`,
  toolKind: "execute",
  status,
  content: [],
  canCancel,
});

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
});

async function render(entries: Entry[]) {
  const h = await loadStore();
  h.init({}, { threadId: "t", rev: 1, entries, hasMore: false });
  const { Row } = await import("../../webview/components/EntryView.js");
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  React.act(() =>
    root!.render(
      React.createElement(
        React.Fragment,
        null,
        ...entries.map((e) => React.createElement(Row, { key: e.key, threadId: "t", entryKey: e.key, live: false })),
      ),
    ),
  );
  return { ...h, host };
}

const key = (el: Element, k: string) => React.act(() => void el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));

describe("permission card", () => {
  it("takes focus; Enter allows once even when 'always' is listed first", async () => {
    const { host, posted } = await render([permission]);
    const card = host.querySelector<HTMLElement>(".permission")!;
    expect(document.activeElement).toBe(card);
    expect(card.textContent).toContain("Enter: Allow ·");
    key(card, "Enter");
    expect(posted.filter((m) => m.type === "permissionResponse")).toEqual([{ type: "permissionResponse", entryId: "p1", optionId: "once" }]);
  });

  it("Esc rejects once", async () => {
    const { host, posted } = await render([permission]);
    key(host.querySelector(".permission")!, "Escape");
    expect(posted.filter((m) => m.type === "permissionResponse")).toEqual([{ type: "permissionResponse", entryId: "p1", optionId: "no" }]);
  });

  // The shapes an agent such as Echadron sends: plan approval rides a switch_mode request, a question a think request.
  const plan: Entry = {
    key: "p2",
    ts: 1,
    kind: "permission",
    requestId: "rq2",
    title: "Ready to code?",
    description: "## Plan\n\n1. Add **greet()**\n2. Test it",
    subject: { type: "tool_call", toolCallId: "plan-1", patch: { kind: "switch_mode", title: "Ready to code?" } },
    options: [
      { optionId: "accept", name: "Yes, start implementing", kind: "allow_once" },
      { optionId: "keep", name: "No, keep planning", kind: "reject_once" },
    ],
  };
  const question: Entry = {
    key: "p3",
    ts: 1,
    kind: "permission",
    requestId: "rq3",
    title: "Which database?",
    description: "Which database?",
    subject: { type: "tool_call", toolCallId: "question-1", patch: { kind: "think", title: "Which database?" } },
    options: [
      { optionId: "choice-0", name: "Postgres", kind: "allow_once" },
      { optionId: "choice-1", name: "SQLite", kind: "allow_once" },
      { optionId: "decline", name: "Skip", kind: "reject_once" },
    ],
  };

  it("shows a plan for review as formatted text, and Enter does not approve it", async () => {
    const { host, posted } = await render([plan]);
    const card = host.querySelector<HTMLElement>(".permission")!;
    expect(card.textContent).toContain("Plan ready for review");
    expect(card.querySelector(".perm-plan strong")?.textContent).toBe("greet()");
    expect(card.textContent).not.toContain("Enter:");
    key(card, "Enter");
    expect(posted.filter((m) => m.type === "permissionResponse")).toEqual([]);
    key(card, "Escape");
    expect(posted.filter((m) => m.type === "permissionResponse")).toEqual([{ type: "permissionResponse", entryId: "p2", optionId: "keep" }]);
  });

  it("shows a question once, with its answers, and Enter picks none of them", async () => {
    const { host, posted } = await render([question]);
    const card = host.querySelector<HTMLElement>(".permission")!;
    expect(card.textContent).toContain("Question");
    expect(card.textContent).not.toContain("Permission required");
    expect(card.textContent!.split("Which database?").length - 1).toBe(1);
    expect([...card.querySelectorAll(".panel-actions button")].map((b) => b.textContent)).toEqual(["Postgres", "SQLite", "Skip"]);
    key(card, "Enter");
    expect(posted.filter((m) => m.type === "permissionResponse")).toEqual([]);
  });
});

describe("tool call", () => {
  it("shows cancelled and paused states", async () => {
    const { host } = await render([tool("cancelled"), tool("paused")]);
    expect(host.querySelector(".tool.cancelled .tool-status")?.textContent).toContain("Cancelled");
    expect(host.querySelector(".tool.paused .tool-status")?.textContent).toContain("Paused");
  });

  it("offers Stop only while the agent says the tool can be cancelled", async () => {
    const { host, posted } = await render([tool("in_progress", true), tool("cancelled", true)]);
    const stops = host.querySelectorAll<HTMLButtonElement>(".tool-stop");
    expect(stops).toHaveLength(1);
    React.act(() => stops[0].click());
    expect(posted.filter((m) => m.type === "tool.cancel")).toEqual([{ type: "tool.cancel", threadId: "t", toolCallId: "tc-in_progress" }]);
  });
});
