import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorContextSource, SELECTION_CAP } from "../../src/editorContext";
import { EventEmitter, Position, Uri, extensions, languages, window, workspace } from "../vscode-fake";

type AnyRecord = Record<string, unknown>;
const docChanges = new EventEmitter<unknown>();
const diagChanges = new EventEmitter<unknown>();
const getDiagnostics = vi.fn(() => [] as unknown[]);

const file = Uri.file("/ws/src/app.ts");
function editor(text: string, from: number, to: number) {
  return {
    document: {
      uri: file,
      offsetAt: (p: Position) => p.character,
      getText: (r: { start: Position; end: Position }) => text.slice(r.start.character, r.end.character),
    },
    selection: { start: new Position(0, from), end: new Position(0, to), active: new Position(0, to), isEmpty: from === to },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  getDiagnostics.mockClear();
  (workspace as unknown as AnyRecord).onDidChangeTextDocument = docChanges.event;
  (languages as unknown as AnyRecord).onDidChangeDiagnostics = diagChanges.event;
  (languages as unknown as AnyRecord).getDiagnostics = getDiagnostics;
  (extensions as unknown as AnyRecord).onDidChange = new EventEmitter<void>().event;
});
afterEach(() => {
  vi.useRealTimers();
  window.activeTextEditor = undefined;
});

describe("editor context", () => {
  it("inlines a selection up to 20k characters and sends only the range beyond that", () => {
    const text = "x".repeat(SELECTION_CAP + 1);
    const source = new EditorContextSource();

    window.activeTextEditor = editor(text, 0, SELECTION_CAP);
    expect(source.capture()?.selection).toEqual({ range: { startLine: 1, endLine: 1 }, text: "x".repeat(SELECTION_CAP) });

    window.activeTextEditor = editor(text, 0, SELECTION_CAP + 1);
    expect(source.capture()?.selection).toEqual({ range: { startLine: 1, endLine: 1 }, text: "", omitted: true });
    source.dispose();
  });

  it("refreshes only for the files it shows, and not at all while inactive", () => {
    window.activeTextEditor = editor("const a = 1;", 0, 0);
    const source = new EditorContextSource(150);
    source.setActive(true);
    const refreshes = () => {
      const n = getDiagnostics.mock.calls.length;
      getDiagnostics.mockClear();
      return n;
    };
    refreshes();

    const output = { scheme: "output", fsPath: "extension-output-1", toString: () => "output:extension-output-1" };
    docChanges.fire({ document: { uri: output }, contentChanges: [{}] });
    docChanges.fire({ document: { uri: Uri.file("/ws/other.ts") }, contentChanges: [{}] });
    diagChanges.fire({ uris: [Uri.file("/ws/other.ts")] });
    vi.advanceTimersByTime(500);
    expect(refreshes()).toBe(0);

    docChanges.fire({ document: { uri: file }, contentChanges: [{}] });
    diagChanges.fire({ uris: [file] });
    vi.advanceTimersByTime(500);
    expect(refreshes()).toBe(1); // both coalesced into one refresh

    source.setActive(false);
    docChanges.fire({ document: { uri: file }, contentChanges: [{}] });
    vi.advanceTimersByTime(500);
    expect(refreshes()).toBe(0);
    source.dispose();
  });

  it("keeps git status live once shown, even after a capture while hidden", () => {
    const repoChanged = new EventEmitter<void>();
    const state = {
      indexChanges: [] as { uri: typeof file; status: number }[],
      workingTreeChanges: [] as { uri: typeof file; status: number }[],
      untrackedChanges: [] as { uri: typeof file; status: number }[],
      onDidChange: repoChanged.event,
    };
    const git = { repositories: [{ state }], onDidOpenRepository: new EventEmitter().event, onDidCloseRepository: new EventEmitter().event };
    const getExtension = extensions.getExtension;
    (extensions as unknown as AnyRecord).getExtension = () => ({ isActive: true, exports: { getAPI: () => git } });
    try {
      window.activeTextEditor = editor("const a = 1;", 0, 0);
      const source = new EditorContextSource(150);
      expect(source.capture()?.git).toBeUndefined();

      source.setActive(true);
      const seen: (string | undefined)[] = [];
      source.onDidChange((c) => seen.push(c?.git));
      state.workingTreeChanges = [{ uri: file, status: 5 }];
      repoChanged.fire();
      vi.advanceTimersByTime(500);
      expect(seen).toEqual(["M"]);
      source.dispose();
    } finally {
      (extensions as unknown as AnyRecord).getExtension = getExtension;
    }
  });
});
