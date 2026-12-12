import { describe, expect, it, vi } from "vitest";
import type { AnyHostMsg, BlobRef, Disposable, Entry, HostMsg, TxOp, ViewMsg } from "../../src/protocol";
import { HostController, type SessionsPort } from "../../src/host/controller";
import { contentSecurityPolicy, webviewHtml } from "../../src/host/html";
import { noThreadState, type ThreadState } from "../../src/host/hostState";
import { FRAME_MS } from "../../src/host/viewHub";
import { FakeClock } from "../helpers/fakeClock";

const note = (key: string): Entry => ({ key, ts: 0, kind: "notice", level: "info", text: key });

/** The engine as the host sees it: threads open on request, ops and slices are pushed. */
class FakeSessions implements SessionsPort {
  readonly opening = new Map<string, { resolve: () => void; signal: AbortSignal }>();
  readonly resident = new Map<string, Entry[]>();
  readonly handled: ViewMsg[] = [];
  private opsCb: ((t: string, ops: readonly TxOp[]) => void) | undefined;
  private stateCb: ((t: string, slice: keyof ThreadState, v: never) => void) | undefined;

  open(threadId: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) =>
      this.opening.set(threadId, {
        signal,
        resolve: () => {
          this.resident.set(threadId, [note(`${threadId}:hello`)]);
          resolve();
        },
      }),
    );
  }
  tail(threadId: string) {
    return { entries: this.resident.get(threadId) ?? [], hasMore: false };
  }
  threadState(): ThreadState {
    return noThreadState();
  }
  onOps(cb: (t: string, ops: readonly TxOp[]) => void): Disposable {
    this.opsCb = cb;
    return { dispose: () => (this.opsCb = undefined) };
  }
  onThreadState(cb: (t: string, slice: keyof ThreadState, v: never) => void): Disposable {
    this.stateCb = cb;
    return { dispose: () => (this.stateCb = undefined) };
  }
  handle(msg: ViewMsg) {
    this.handled.push(msg);
    return msg.type === "queue.add" ? { itemId: "q1" } : undefined;
  }
  emit(threadId: string, ops: TxOp[]) {
    this.opsCb?.(threadId, ops);
  }
  slice(threadId: string, slice: keyof ThreadState, value: unknown) {
    this.stateCb?.(threadId, slice, value as never);
  }
}

function setup() {
  const clock = new FakeClock();
  const sessions = new FakeSessions();
  const blobs = new Map<string, Uint8Array>([["abc", new TextEncoder().encode("@@ -1 +1 @@")]]);
  const store = {
    loadPage: vi.fn(async (_t: string, before: string) => ({ entries: [note(`before ${before}`)], hasMore: false })),
    getBlob: async (ref: BlobRef) => blobs.get(ref.id),
  };
  const c = new HostController({ sessions, store, clock });
  const view = (kind: "sidebar" | "panel", threadId?: string) => {
    const got: AnyHostMsg[] = [];
    const id = c.attach({ post: async (m) => got.push(m) > 0 }, kind, { threadId });
    const of = <T extends HostMsg["type"]>(type: T) =>
      got.filter((m): m is Extract<HostMsg, { type: T }> => m.type === type);
    return { id, got, of, hello: () => c.receive(id, { type: "hello", protocol: 2, viewId: id }) };
  };
  return { c, clock, sessions, store, view };
}

describe("HostController", () => {
  it("focus switches serialize: a superseded thread is never shown, the newest is", async () => {
    const { c, sessions, view } = setup();
    const side = view("sidebar");
    await side.hello();
    const first = c.focusThread("t1");
    const second = c.focusThread("t2");
    await vi.waitFor(() => expect(sessions.opening.has("t1")).toBe(true));
    expect(sessions.opening.get("t1")!.signal.aborted).toBe(true);
    sessions.opening.get("t1")!.resolve();
    await expect(first).resolves.toBe(false);
    expect(c.focusedThread).toBeUndefined();

    await vi.waitFor(() => expect(sessions.opening.has("t2")).toBe(true));
    sessions.opening.get("t2")!.resolve();
    await expect(second).resolves.toBe(true);
    expect(c.focusedThread).toBe("t2");
    expect(side.of("tx.reset").map((m) => [m.threadId, m.entries])).toEqual([["t2", [note("t2:hello")]]]);
    expect(c.state.get("threads").activeThreadId).toBe("t2");
  });

  it("new chat clears the sidebar's transcript, and the old thread's ops no longer reach it", async () => {
    const { c, sessions, clock, view } = setup();
    const side = view("sidebar");
    await side.hello();
    const p = c.focusThread("t1");
    await vi.waitFor(() => expect(sessions.opening.has("t1")).toBe(true));
    sessions.opening.get("t1")!.resolve();
    await p;
    await c.focusThread(undefined);
    sessions.emit("t1", [{ op: "upsert", entry: note("t1:later") }]);
    clock.advance(FRAME_MS);

    // What the sidebar shows: the last init or reset, plus ops for the thread it was given.
    let shown: { threadId?: string; entries: Entry[] } = { entries: [] };
    for (const m of side.got as HostMsg[]) {
      if (m.type === "init") shown = { threadId: m.tx?.threadId, entries: m.tx?.entries ?? [] };
      if (m.type === "tx.reset") shown = { threadId: m.threadId, entries: m.entries };
      if (m.type === "tx.ops" && m.threadId === shown.threadId)
        shown.entries = [...shown.entries, ...m.ops.flatMap((o) => (o.op === "upsert" ? [o.entry] : []))];
    }
    expect(shown).toEqual({ threadId: undefined, entries: [] });
    expect(c.state.get("threads").activeThreadId).toBeUndefined();
  });

  it("a panel stays on its thread while the sidebar follows focus", async () => {
    const { c, sessions, clock, view } = setup();
    const panel = view("panel", "t9");
    await panel.hello();
    const p = c.focusThread("t1");
    await vi.waitFor(() => expect(sessions.opening.has("t1")).toBe(true));
    sessions.opening.get("t1")!.resolve();
    await p;
    const side = view("sidebar");
    await side.hello();
    sessions.emit("t9", [{ op: "upsert", entry: note("panel only") }]);
    sessions.slice("t1", "queue", []);
    clock.advance(FRAME_MS);
    expect(panel.of("tx.ops").map((m) => m.threadId)).toEqual(["t9"]);
    expect(side.of("init")[0].tx?.threadId).toBe("t1");
    expect(side.of("tx.ops")).toEqual([]);
    expect(side.of("state.patch").map((m) => m.slice)).toContain("queue");
    expect(panel.of("state.patch").map((m) => m.slice)).not.toContain("queue");
  });

  it("serves pages and blobs from storage and hands everything else to the engine", async () => {
    const { c, sessions, store, view } = setup();
    const v = view("panel", "t1");
    await v.hello();
    await c.receive(v.id, { type: "tx.page", threadId: "t1", beforeKey: "notice:x", limit: 50 });
    expect(store.loadPage).toHaveBeenCalledWith("t1", "notice:x", 50);
    expect(v.of("tx.page")).toEqual([{ type: "tx.page", threadId: "t1", entries: [note("before notice:x")], hasMore: false }]);

    await c.receive(v.id, { type: "blob.get", ref: { id: "abc", bytes: 11 }, requestId: "b1" });
    await c.receive(v.id, { type: "blob.get", ref: { id: "gone", bytes: 1 }, requestId: "b2" });
    await c.receive(v.id, { type: "queue.add", threadId: "t1", text: "later", requestId: "q" });
    expect(v.of("result")).toEqual([
      { type: "result", requestId: "b1", ok: true, data: "@@ -1 +1 @@" },
      { type: "result", requestId: "b2", ok: false, error: "blob gone is not stored" },
      { type: "result", requestId: "q", ok: true, data: { itemId: "q1" } },
    ]);
    expect(sessions.handled.map((m) => m.type)).toEqual(["queue.add"]);
  });

  it("renders a page whose CSP allows only the extension's scripts, workers and media", () => {
    const html = webviewHtml({
      cspSource: "vscode-webview://x",
      scriptUri: "vscode-webview://x/dist/main.webview.js",
      styleUri: "vscode-webview://x/dist/styles.css",
      viewId: 'view-1"><script>',
      nonce: "a".repeat(32),
    });
    expect(html).toContain(`content="${contentSecurityPolicy("vscode-webview://x", "a".repeat(32))}"`);
    expect(contentSecurityPolicy("S", "n")).toBe(
      "default-src 'none'; script-src 'nonce-n' S; style-src S 'unsafe-inline'; img-src S data: https:; media-src S data:; font-src S; worker-src S blob:",
    );
    expect(html).toContain(`<script type="module" nonce="${"a".repeat(32)}"`);
    expect(html).not.toContain("<script>");
    expect(() => webviewHtml({ cspSource: "s", scriptUri: "", styleUri: "", viewId: "v", nonce: "short" })).toThrow();
  });
});
