/**
 * Read-only documents for the left side of change diffs. Content is held in
 * an LRU of 50 and dropped when its document closes, so reviewing many turns
 * does not grow memory without bound. Lazy entries load their bytes (from the
 * change store) only when VS Code asks for them.
 */
import * as vscode from "vscode";

export const DIFF_SCHEME = "shipwreck-diff";
const MAX_ENTRIES = 50;

interface Slot {
  content?: string;
  load?: () => Promise<string>;
}

export class DiffContentStore implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly slots = new Map<string, Slot>();
  private readonly subs: vscode.Disposable[] = [];
  private seq = 0;

  constructor() {
    this.subs.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, this),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.scheme === DIFF_SCHEME) this.slots.delete(d.uri.toString());
      }),
    );
  }

  /** A document with fixed content; same shape as the 0.1.x `DiffUri`. */
  uri(label: string, content: string): vscode.Uri {
    return this.add(label, { content });
  }

  /** A document whose content is produced on first open. */
  lazyUri(label: string, load: () => Promise<string>): vscode.Uri {
    return this.add(label, { load });
  }

  private add(label: string, slot: Slot): vscode.Uri {
    // The label is the last path segment, so the editor picks the language from its extension.
    const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${(this.seq++).toString(36)}/${label}` });
    this.slots.set(uri.toString(), slot);
    while (this.slots.size > MAX_ENTRIES) this.slots.delete(this.slots.keys().next().value!);
    return uri;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const k = uri.toString();
    const slot = this.slots.get(k);
    if (!slot) return "";
    // Touch: most recently used last.
    this.slots.delete(k);
    this.slots.set(k, slot);
    if (slot.content === undefined && slot.load) {
      slot.content = await slot.load().catch(() => "");
      slot.load = undefined;
    }
    return slot.content ?? "";
  }

  get size(): number {
    return this.slots.size;
  }

  dispose(): void {
    for (const s of this.subs.splice(0)) s.dispose();
    this.slots.clear();
  }
}
