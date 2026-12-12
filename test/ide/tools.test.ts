import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { McpDispatcher } from "../../src/ide/protocol";
import { createIdeTools } from "../../src/ide/tools/index";
import { Uri, WorkspaceEdit, fake, resetFake, workspace } from "../vscode-fake";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shipwreck-ide-tools-")));
const rootA = path.join(tmp, "a");
const rootB = path.join(tmp, "b");
const write = (p: string, text: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};
write(path.join(rootA, "README.md"), "root a\n");
write(path.join(rootB, "README.md"), "root b\n");
write(path.join(rootB, "src", "x.ts"), "const a = 1;\nconst b = 2;\nconst c = b;\n");
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const ws = workspace as unknown as Record<string, unknown>;
const touch = vi.fn();
const beforeWrite = vi.fn(async () => undefined);
const applyEdit = vi.fn(async (_e: WorkspaceEdit) => true);
const save = vi.fn(async (u: unknown) => u);

function call(name: string, args: Record<string, unknown>) {
  const d = new McpDispatcher(() => createIdeTools({ changes: { touch, beforeWrite } }), { name: "t", version: "0", instructions: "" });
  return d.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { id: "p", session: "sess" }) as Promise<{
    result: { content: { text: string }[]; isError: boolean };
  }>;
}

const savedFolders = fake.workspaceFolders;
beforeEach(() => {
  resetFake();
  vi.clearAllMocks();
  fake.workspaceFolders = [
    { uri: Uri.file(rootA), name: "a", index: 0 },
    { uri: Uri.file(rootB), name: "b", index: 1 },
  ];
  ws.textDocuments = [];
  ws.applyEdit = applyEdit;
  ws.save = save;
});
afterAll(() => {
  fake.workspaceFolders = savedFolders;
});

describe("IDE tools", () => {
  it("read_file resolves across workspace roots and shows the unsaved buffer", async () => {
    expect((await call("read_file", { path: "README.md" })).result.content[0].text).toBe("1\troot a\n2\t");
    expect((await call("read_file", { path: "b/README.md" })).result.content[0].text).toBe("1\troot b\n2\t");

    const file = path.join(rootB, "src", "x.ts");
    ws.textDocuments = [{ uri: Uri.file(file), isDirty: true, getText: () => "unsaved\n" }];
    const r = await call("read_file", { path: "src/x.ts" });
    expect(r.result.content[0].text).toMatch(/\(unsaved changes shown\)\n1\tunsaved\n2\t$/);
  });

  it("apply_edit goes through a WorkspaceEdit on the undo stack, attributed to the session, then saves", async () => {
    const file = path.join(rootB, "src", "x.ts");
    const r = await call("apply_edit", { path: "src/x.ts", edits: [{ oldText: "const b = 2;", newText: "const b = 3;" }] });
    expect(r.result.isError).toBe(false);

    expect(touch).toHaveBeenCalledWith("sess", [file]);
    expect(beforeWrite).toHaveBeenCalledWith("sess", file);
    expect(applyEdit).toHaveBeenCalledTimes(1);
    const edit = applyEdit.mock.calls[0][0];
    expect(edit.ops).toHaveLength(1);
    // Only the changed character is replaced, so the user's cursor and folds elsewhere stay put.
    expect(edit.ops[0]).toMatchObject({ kind: "replace", text: "3", range: { start: { line: 1, character: 10 }, end: { line: 1, character: 11 } } });
    expect((edit.ops[0].uri as { fsPath: string }).fsPath).toBe(file);
    expect(save).toHaveBeenCalledTimes(1);
    // The tool never writes the file behind the editor's back.
    expect(fs.readFileSync(file, "utf8")).toBe("const a = 1;\nconst b = 2;\nconst c = b;\n");
  });

  it("apply_edit refuses ambiguous or missing text without touching anything", async () => {
    const twice = await call("apply_edit", { path: "src/x.ts", edits: [{ oldText: "const", newText: "let" }] });
    expect(twice.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/more than once/) }] });
    const missing = await call("apply_edit", { path: "src/x.ts", edits: [{ oldText: "nope", newText: "x" }] });
    expect(missing.result.isError).toBe(true);
    const outside = await call("apply_edit", { path: path.join(os.tmpdir(), "elsewhere.ts"), content: "x" });
    expect(outside.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/outside the workspace/) }] });
    expect(applyEdit).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
  });
});
