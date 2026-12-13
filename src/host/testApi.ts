/**
 * What the end-to-end suite (test/e2e) reaches in a real VS Code. Built only
 * when the extension runs under the test runner (`ExtensionMode.Test`), so a
 * user's install never exposes it.
 *
 * The suite acts like a chat webview: it posts the same messages through the
 * same hub a real view uses, and reads back what the views are shown.
 */

import type { Entry, HostState, ViewMsg } from "../protocol";
import type { HostController } from "./controller";
import type { ViewInfo } from "./viewHub";

export interface TestApi {
  /** Every chat view the hub serves (sidebar views and editor tabs). */
  views(): ViewInfo[];
  /** Post `msg` as if view `viewId` had sent it. */
  send(viewId: string, msg: ViewMsg): Promise<void>;
  /** The full state a view bound to `threadId` is shown. */
  state(threadId?: string): HostState;
  /** The loaded transcript of `threadId`, oldest first. */
  entries(threadId: string): Entry[];
  /** The number on the chat view's badge (0 when it has none). */
  badge(): number;
}

export function createTestApi(d: {
  controller: HostController;
  tail(threadId: string): { entries: Entry[] };
  threadState(threadId: string): Partial<HostState>;
  badge(): number;
}): TestApi {
  return {
    views: () => d.controller.hub.list(),
    send: (viewId, msg) => d.controller.receive(viewId, msg),
    state: (threadId) => ({ ...d.controller.state.all(), ...(threadId ? d.threadState(threadId) : {}) }) as HostState,
    entries: (threadId) => [...d.tail(threadId).entries],
    badge: d.badge,
  };
}
