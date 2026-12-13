// @vitest-environment happy-dom
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Entry } from "../../src/protocol/domain";
import { computeWindow, offsetsOf } from "../../webview/virtual";
import { loadStore, session } from "./env";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (i: number): Entry =>
  i % 2
    ? { key: `k${i}`, ts: i, kind: "agent_message", messageId: `k${i}`, parts: [{ type: "text", text: `answer ${i}` }] }
    : { key: `k${i}`, ts: i, kind: "user_message", messageId: `k${i}`, parts: [{ type: "text", text: `question ${i}` }] };

/* A ResizeObserver the test drives: `fire()` reports every observed row at a height. */
const observers: { cb: ResizeObserverCallback; els: Set<Element> }[] = [];
class FakeResizeObserver {
  private rec: { cb: ResizeObserverCallback; els: Set<Element> };
  constructor(cb: ResizeObserverCallback) {
    this.rec = { cb, els: new Set() };
    observers.push(this.rec);
  }
  observe(el: Element) {
    this.rec.els.add(el);
  }
  unobserve(el: Element) {
    this.rec.els.delete(el);
  }
  disconnect() {
    this.rec.els.clear();
  }
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function fire(height: number) {
  for (const o of observers) {
    const records = [...o.els].map((target) => ({ target, borderBoxSize: [{ blockSize: height, inlineSize: 300 }] }));
    React.act(() => o.cb(records as unknown as ResizeObserverEntry[], o as unknown as ResizeObserver));
  }
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  observers.length = 0;
});

async function mount(n: number) {
  const h = await loadStore();
  h.init({ session: session("running") }, { threadId: "t", rev: 1, entries: Array.from({ length: n }, (_, i) => entry(i)), hasMore: false });
  const { MessageList } = await import("../../webview/components/MessageList.js");
  const host = document.createElement("div");
  document.body.appendChild(host);
  let commits = 0;
  const tree = React.createElement(
    React.Profiler,
    {
      id: "list",
      onRender: () => commits++,
    },
    React.createElement(MessageList),
  );
  root = createRoot(host);
  React.act(() => root!.render(tree));
  const scroller = host.querySelector<HTMLElement>(".messages")!;
  return { ...h, host, scroller, commits: () => commits };
}

describe("windowing math", () => {
  it("mounts a bounded window that ends at the last row when stuck to the bottom", () => {
    const offsets = offsetsOf(2000, () => 50);
    const w = computeWindow(offsets, { scrollTop: 0, viewport: 600, overscan: 400, stick: true });
    expect(w.end).toBe(2000);
    expect(w.end - w.start).toBeLessThanOrEqual(Math.ceil((600 + 400) / 50) + 1);
    expect(w.top + (w.end - w.start) * 50 + w.bottom).toBe(w.total);
  });

  it("covers the viewport anywhere in the list", () => {
    const offsets = offsetsOf(500, (i) => 20 + (i % 7) * 30);
    for (const scrollTop of [0, 1234, 5000, offsets[500] - 300]) {
      const w = computeWindow(offsets, { scrollTop, viewport: 300, overscan: 0, stick: false });
      expect(offsets[w.start]).toBeLessThanOrEqual(scrollTop);
      expect(offsets[w.end]).toBeGreaterThanOrEqual(Math.min(scrollTop + 300, offsets[500]));
    }
  });
});

describe("message list", () => {
  it("mounts a bounded number of rows for a long thread", async () => {
    const { host } = await mount(2000);
    const rows = host.querySelectorAll(".row-wrap").length;
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThanOrEqual(40);
    expect(host.querySelector(".row-wrap:last-child")?.getAttribute("data-key")).toBe("k1999");
  });

  it("follows new content while at the bottom and stays put once the user scrolls up", async () => {
    const { scroller } = await mount(30);
    let scrollHeight = 3000;
    Object.defineProperty(scroller, "scrollHeight", { get: () => scrollHeight });
    Object.defineProperty(scroller, "clientHeight", { get: () => 500 });

    fire(100);
    expect(scroller.scrollTop).toBe(3000);

    scrollHeight = 3400;
    fire(110);
    expect(scroller.scrollTop).toBe(3400);

    scroller.scrollTop = 200;
    scroller.dispatchEvent(new Event("scroll"));
    await React.act(frame);
    scrollHeight = 3800;
    fire(120);
    expect(scroller.scrollTop).toBe(200);
  });

  it("observes only the mounted rows as the window moves", async () => {
    const { host, scroller } = await mount(2000);
    Object.defineProperty(scroller, "scrollHeight", { get: () => 200_000 });
    const observed = () => observers.reduce((n, o) => n + o.els.size, 0);
    const bottom = [...host.querySelectorAll(".row-wrap")];
    expect(observed()).toBe(bottom.length);

    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
    await React.act(frame);

    const top = [...host.querySelectorAll(".row-wrap")];
    expect(top[0].getAttribute("data-key")).toBe("k0");
    expect(observed()).toBe(top.length);
    for (const el of bottom) expect(observers.some((o) => o.els.has(el))).toBe(false);
  });

  it("does not render the list again when a mounted row grows and the window stays", async () => {
    const { host, commits } = await mount(2000);
    fire(100);
    fire(100);
    const before = commits();
    const last = host.querySelector(".row-wrap:last-child")!;
    // Only the newest row grows, as it does while a reply streams.
    for (const o of observers) {
      if (!o.els.has(last)) continue;
      const records = [{ target: last, borderBoxSize: [{ blockSize: 130, inlineSize: 300 }] }];
      React.act(() => o.cb(records as unknown as ResizeObserverEntry[], o as unknown as ResizeObserver));
    }
    expect(commits()).toBe(before);
    expect(host.querySelector(".row-wrap:last-child")?.getAttribute("data-key")).toBe("k1999");
  });

  it("streams 1,000 chunks into a 2,000-entry thread with at most one commit per frame", async () => {
    const { store, commits } = await mount(2000);
    const before = commits();
    const frames = 20;
    for (let f = 0; f < frames; f++) {
      for (let c = 0; c < 50; c++) {
        const rev = 2 + f * 50 + c;
        store.handleHostMessage({ type: "tx.ops", threadId: "t", rev, ops: [{ op: "append", key: "k1999", part: 0, text: c % 10 === 9 ? "end.\n\n" : "chunk " }] });
      }
      React.act(() => store.flush());
    }
    expect(commits() - before).toBeLessThanOrEqual(frames);
    const last = store.getState().entries[1999];
    expect(last.kind === "agent_message" && last.parts[0].type === "text" && last.parts[0].text.length).toBe("answer 1999".length + frames * 50 * 6);
  });
});
