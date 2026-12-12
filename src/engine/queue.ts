/**
 * The local prompt queue of one thread: prompts written while the agent is
 * busy. The user can edit, reorder or remove them; the session drains the
 * queue one item at a time when the agent goes idle. Every change is
 * reported through `onChange`, which the session persists through
 * ThreadStorePort.saveQueue.
 */

import type { Attachment } from "../types";
import type { QueueItem } from "../protocol";

export class PromptQueue {
  private list: QueueItem[];

  constructor(
    items: readonly QueueItem[],
    private readonly onChange: (items: QueueItem[]) => void,
    private readonly newId: () => string,
    private readonly now: () => number,
  ) {
    // An item that was sending when the window closed is queued again; its delivery was never confirmed.
    this.list = items.map((i) => (i.state === "sending" ? { ...i, state: "queued" } : i));
  }

  get items(): readonly QueueItem[] {
    return this.list;
  }

  get size(): number {
    return this.list.length;
  }

  get(itemId: string): QueueItem | undefined {
    return this.list.find((i) => i.itemId === itemId);
  }

  add(text: string, attachments: Attachment[] = []): QueueItem {
    const item: QueueItem = { itemId: this.newId(), text, attachments, createdAt: this.now(), state: "queued" };
    this.set([...this.list, item]);
    return item;
  }

  /** Edit text and attachments; a failed item becomes queued again. */
  edit(itemId: string, text: string, attachments?: Attachment[]): boolean {
    return this.update(itemId, (i) => ({
      ...i,
      text,
      attachments: attachments ?? i.attachments,
      state: "queued",
      error: undefined,
    }));
  }

  remove(itemId: string): QueueItem | undefined {
    const item = this.get(itemId);
    if (item) this.set(this.list.filter((i) => i !== item));
    return item;
  }

  /** Move an item to `index` (clamped). */
  move(itemId: string, index: number): boolean {
    const item = this.get(itemId);
    if (!item) return false;
    const rest = this.list.filter((i) => i !== item);
    const at = Math.max(0, Math.min(rest.length, Math.trunc(index)));
    this.set([...rest.slice(0, at), item, ...rest.slice(at)]);
    return true;
  }

  fail(itemId: string, error: string): boolean {
    return this.update(itemId, (i) => ({ ...i, state: "failed", error }));
  }

  /** The next item to send: the first queued one. Failed items wait for the user. */
  next(): QueueItem | undefined {
    return this.list.find((i) => i.state === "queued");
  }

  private update(itemId: string, fn: (i: QueueItem) => QueueItem): boolean {
    let hit = false;
    const next = this.list.map((i) => {
      if (i.itemId !== itemId) return i;
      hit = true;
      return fn(i);
    });
    if (hit) this.set(next);
    return hit;
  }

  private set(items: QueueItem[]): void {
    this.list = items;
    this.onChange(items);
  }
}
