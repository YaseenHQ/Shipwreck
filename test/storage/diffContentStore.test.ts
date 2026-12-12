import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DiffContentStore } from "../../src/edits/diffContentStore";

type Doc = { uri: vscode.Uri };
const opened = new Set<(d: Doc) => void>();
const closed = new Set<(d: Doc) => void>();
const on = (set: Set<(d: Doc) => void>) => (fn: (d: Doc) => void) => {
  set.add(fn);
  return { dispose: () => set.delete(fn) };
};
const ws = vscode.workspace as unknown as Record<string, unknown>;
const uriApi = vscode.Uri as unknown as Record<string, unknown>;

beforeEach(() => {
  ws.registerTextDocumentContentProvider = () => ({ dispose: () => undefined });
  ws.onDidOpenTextDocument = on(opened);
  ws.onDidCloseTextDocument = on(closed);
  uriApi.from = (c: { scheme: string; path: string }) => ({ ...c, toString: () => `${c.scheme}:${c.path}` });
});
afterEach(() => {
  for (const k of ["registerTextDocumentContentProvider", "onDidOpenTextDocument", "onDidCloseTextDocument"]) delete ws[k];
  delete uriApi.from;
  opened.clear();
  closed.clear();
});

/** What VS Code does when an editor shows a document, and when it lets it go. */
async function show(store: DiffContentStore, uri: vscode.Uri): Promise<string> {
  const text = await store.provideTextDocumentContent(uri);
  for (const f of opened) f({ uri });
  return text;
}
const close = (uri: vscode.Uri) => closed.forEach((f) => f({ uri }));

describe("diff content store", () => {
  it("serves every left side of a 60-file review, and keeps open documents past the cap", async () => {
    const store = new DiffContentStore();
    const review = Array.from({ length: 60 }, (_, i) => store.lazyUri(`f${i}.ts`, async () => `before ${i}`));
    const texts = await Promise.all(review.map((u) => show(store, u)));
    expect(texts).toEqual(review.map((_, i) => `before ${i}`));

    // A later review; the first one's documents are still open.
    const next = Array.from({ length: 60 }, (_, i) => store.uri(`g${i}.ts`, `later ${i}`));
    for (const u of next) close((await show(store, u), u));
    expect(await store.provideTextDocumentContent(review[0])).toBe("before 0");

    // Closed documents fall back to an LRU of 50.
    for (const u of review) close(u);
    expect(store.size).toBe(50);
    store.dispose();
  });
});
