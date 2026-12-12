/**
 * Read-only documents for the left side of change diffs. Content of closed
 * documents is held in an LRU of 50, so reviewing many turns does not grow
 * memory without bound. Lazy entries load their bytes (from the change
 * store) only when VS Code asks for them.
 *
 * A document that is open, or that VS Code has not asked for yet, is never
 * evicted: a review of more than 50 files hands out all its URIs before any
 * is read, and a dropped slot would show as an empty (new) file.
 */
import * as vscode from "vscode";

export const DIFF_SCHEME = "shipwreck-diff";
/** Closed documents whose content is kept. */
const MAX_CLOSED = 50;
/** URIs handed out but never read (a review the user did not scroll through). */
const MAX_UNREAD = 2_000;

interface Slot {
  content?: string;
  load?: () => Promise<string>;
  loading?: Promise<string>;
  /** VS Code has asked for the content at least once. */
  read: boolean;
  open: boolean;
}

export class DiffContentStore implements vscode.TextDocumentContentProvider, vscode.Disposable {
  /** Least recently used first. */
  private readonly slots = new Map<string, Slot>();
  private readonly subs: vscode.Disposable[] = [];
  private seq = 0;

  constructor() {
    this.subs.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, this),
      vscode.workspace.onDidOpenTextDocument((d) => {
        const slot = d.uri.scheme === DIFF_SCHEME ? this.slots.get(d.uri.toString()) : undefined;
        if (slot) slot.open = true;
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        const slot = d.uri.scheme === DIFF_SCHEME ? this.slots.get(d.uri.toString()) : undefined;
        if (!slot) return;
        slot.open = false;
        this.evict();
      }),
    );
  }

  /** A document with fixed content; same shape as the 0.1.x `DiffUri`. */
  uri(label: string, content: string): vscode.Uri {
    return this.add(label, { content, read: false, open: false });
  }

  /** A document whose content is produced on first open. */
  lazyUri(label: string, load: () => Promise<string>): vscode.Uri {
    return this.add(label, { load, read: false, open: false });
  }

  private add(label: string, slot: Slot): vscode.Uri {
    // The label is the last path segment, so the editor picks the language from its extension.
    const uri = vscode.Uri.from({ scheme: DIFF_SCHEME, path: `/${(this.seq++).toString(36)}/${label}` });
    this.slots.set(uri.toString(), slot);
    this.evict();
    return uri;
  }

  /** Drops the least recently used closed documents past the cap, and unread ones past theirs. */
  private evict(): void {
    let closed = 0;
    let unread = 0;
    for (const s of this.slots.values()) {
      if (s.open) continue;
      if (s.read) closed++;
      else unread++;
    }
    for (const [k, s] of this.slots) {
      if (closed <= MAX_CLOSED && unread <= MAX_UNREAD) break;
      if (s.open) continue;
      if (s.read && closed > MAX_CLOSED) {
        this.slots.delete(k);
        closed--;
      } else if (!s.read && unread > MAX_UNREAD) {
        this.slots.delete(k);
        unread--;
      }
    }
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const k = uri.toString();
    const slot = this.slots.get(k);
    if (!slot) return "";
    // Touch: most recently used last.
    this.slots.delete(k);
    this.slots.set(k, slot);
    slot.read = true;
    if (slot.content === undefined && slot.load) {
      // Concurrent requests for one document share the load.
      slot.loading ??= slot.load().catch(() => "");
      slot.content = await slot.loading;
      slot.load = slot.loading = undefined;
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
