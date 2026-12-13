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

  it("shows the plan of a v1 plan approval, which has no description and carries the plan as tool input", async () => {
    // ACP v1 request_permission: toolCall { kind: "switch_mode", rawInput: { plan } } and no description field.
    const v1Plan: Entry = {
      ...plan,
      key: "p4",
      description: undefined,
      subject: { type: "tool_call", toolCallId: "plan-2", patch: { kind: "switch_mode", status: "pending", rawInput: { plan: "1. Add **greet()**" } } },
    };
    const { host } = await render([v1Plan]);
    expect(host.querySelector(".perm-plan strong")?.textContent).toBe("greet()");
  });
});

describe("elicitation form", () => {
  // The requestedSchema an agent such as Echadron builds from an MCP server's fields.
  const form: Entry = {
    key: "e1",
    ts: 1,
    kind: "elicitation",
    requestId: "el1",
    mode: "form",
    message: "deploy: Where to?",
    schema: {
      type: "object",
      properties: {
        region: { type: "string", oneOf: [{ const: "eu", title: "Europe" }, { const: "us", title: "America" }], title: "Region", default: "eu" },
        tags: { type: "array", items: { anyOf: [{ const: "web", title: "Web tier" }, { const: "db", title: "Database" }] }, title: "Tags", default: ["web"] },
        replicas: { type: "integer", minimum: 1, title: "Replicas", default: 2 },
        dryRun: { type: "boolean", title: "Dry run", default: true },
        note: { type: "string", title: "Note" },
      },
      required: ["region", "tags"],
    },
  };

  it("submits the defaults it shows for fields left alone", async () => {
    const { host, posted } = await render([form]);
    const submit = [...host.querySelectorAll<HTMLButtonElement>(".panel-actions button")].find((b) => b.textContent === "Submit")!;
    React.act(() => submit.click());
    expect(posted.filter((m) => m.type === "elicitationResponse")).toEqual([
      { type: "elicitationResponse", entryId: "e1", action: "accept", content: { region: "eu", tags: ["web"], replicas: 2, dryRun: true } },
    ]);
  });

  it("offers a titled multi-select's choices instead of a free-text list", async () => {
    const { host } = await render([form]);
    const multi = host.querySelector<HTMLSelectElement>("select[multiple]")!;
    expect([...multi.options].map((o) => [o.value, o.textContent, o.selected])).toEqual([
      ["web", "Web tier", true],
      ["db", "Database", false],
    ]);
    expect(host.querySelector("input[placeholder='comma separated']")).toBeNull();
  });

  it("sends number choices back as numbers, and finds choices behind an empty enum", async () => {
    const numbers: Entry = {
      ...form,
      schema: {
        type: "object",
        properties: {
          size: { type: "integer", enum: [1, 2, 3], title: "Size" },
          ports: { type: "array", items: { enum: [], anyOf: [{ const: 80, title: "HTTP" }, { const: 443, title: "HTTPS" }] }, title: "Ports" },
        },
      },
    };
    const { host, posted } = await render([numbers]);
    const [single, multi] = [...host.querySelectorAll<HTMLSelectElement>("select")];
    React.act(() => {
      single.value = "2";
      single.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect([...multi.options].map((o) => o.textContent)).toEqual(["HTTP", "HTTPS"]);
    React.act(() => {
      multi.options[1].selected = true;
      multi.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const submit = [...host.querySelectorAll<HTMLButtonElement>(".panel-actions button")].find((b) => b.textContent === "Submit")!;
    React.act(() => submit.click());
    expect(posted.find((m) => m.type === "elicitationResponse")).toMatchObject({ content: { size: 2, ports: [443] } });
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
