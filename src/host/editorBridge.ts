/**
 * The active editor as chat context: the composer's editor chip, the
 * include/exclude toggle, and attachment badges (diagnostics and git state).
 *
 * The editor is watched only while a chat view is visible. The chip starts
 * included or not per `shipwreck.context.activeFile`; a toggle lasts until
 * the next send.
 */

import type { EditorSlice, HostMsg } from "../protocol";
import type { Attachment, EditorContext, FileContext } from "../types";

export interface EditorContextPort {
  editorContext: {
    setActive(active: boolean): void;
    onDidChange(cb: (c: EditorContext | undefined) => void): { dispose(): void };
    capture(): EditorContext | undefined;
  };
  watchFiles(uris: readonly string[]): void;
  fileContext(uri: string): FileContext;
}

export class EditorBridge {
  private enabled: boolean;
  private context: EditorContext | undefined;
  private readonly watched = new Map<string, string[]>();
  private readonly sub: { dispose(): void };

  constructor(
    private readonly ide: EditorContextPort | undefined,
    private readonly publish: (slice: EditorSlice) => void,
    private readonly sendTo: (viewId: string, msg: HostMsg) => void,
    /** `shipwreck.context.activeFile`: whether the chip starts included. */
    private readonly includeByDefault: () => boolean = () => true,
  ) {
    this.enabled = includeByDefault();
    this.sub = ide?.editorContext.onDidChange((c) => {
      if (c?.uri !== this.context?.uri) this.enabled = this.includeByDefault();
      this.context = c;
      this.emit();
    }) ?? { dispose: () => undefined };
  }

  /** Track the editor only while a chat view is on screen. */
  setActive(active: boolean): void {
    this.ide?.editorContext.setActive(active);
  }

  setEnabled(uri: string, enabled: boolean): void {
    if (this.context && this.context.uri !== uri) return;
    this.enabled = enabled;
    this.emit();
  }

  /** The prompt's attachments plus the editor chip when it is included. */
  withContext(attachments: readonly Attachment[]): Attachment[] {
    const out = attachments.map((a) => this.enrich(a));
    const c = this.ide?.editorContext.capture();
    if (!c || !this.enabled) return out;
    const range = c.selection?.range;
    if (out.some((a) => a.uri === c.uri && a.range?.startLine === range?.startLine && a.range?.endLine === range?.endLine)) return out;
    out.push({
      uri: c.uri,
      name: c.name,
      contextSource: "active-editor",
      kind: c.selection ? "selection" : "file",
      ...(c.selection ? { range: c.selection.range, ...(c.selection.omitted ? {} : { text: c.selection.text }) } : {}),
      fileContext: { diagnostics: c.diagnostics, ...(c.git ? { git: c.git } : {}) },
    });
    return out;
  }

  /** A send went out: the chip goes back to its default for the next one. */
  accepted(): void {
    const next = this.includeByDefault();
    if (this.enabled === next) return;
    this.enabled = next;
    this.emit();
  }

  enrich(a: Attachment): Attachment {
    if (!this.ide || a.fileContext || !a.uri.startsWith("file:") || a.kind === "folder") return a;
    return { ...a, fileContext: this.ide.fileContext(a.uri) };
  }

  /** The files a view shows as chips; each gets its badges now. */
  watch(viewId: string, uris: readonly string[]): void {
    if (uris.length) this.watched.set(viewId, [...uris]);
    else this.watched.delete(viewId);
    this.ide?.watchFiles([...new Set([...this.watched.values()].flat())]);
    if (!this.ide) return;
    for (const uri of uris) if (uri.startsWith("file:")) this.sendTo(viewId, { type: "fileContext", uri, context: this.ide.fileContext(uri) });
  }

  slice(): EditorSlice {
    return { ...(this.context ? { context: this.context } : {}), enabled: this.enabled };
  }

  private emit(): void {
    this.publish(this.slice());
  }

  dispose(): void {
    this.sub.dispose();
  }
}
