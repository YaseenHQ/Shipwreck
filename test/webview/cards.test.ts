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
