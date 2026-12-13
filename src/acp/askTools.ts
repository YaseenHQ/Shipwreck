/**
 * The tool call a permission request names, and whether it becomes a card.
 *
 * Agents ride `session/request_permission` for more than tool calls: a plan
 * approval (`switch_mode`), a multiple-choice question (`think`) or a URL to
 * open (`fetch`) names a tool call id the agent never reports in a
 * `session/update`. A tool card made from such a subject would duplicate the
 * permission card and spin forever, since no update ever finishes it.
 *
 * So an unreported subject of those asking kinds (`switch_mode`, `think`)
 * makes no card unless it names files (edit tracking must see them before
 * they change). Any other subject is a real tool call that some agents only
 * report after approval, so it still gets its card; if the request is
 * refused and the agent never reported the call, the card is closed as
 * cancelled. (A `fetch` URL request only comes from agents that lack URL
 * elicitation, which Shipwreck offers, and a real fetch tool needs its card.)
 */
import type { DomainEvent, Patch, PermissionAnswer, PermissionOption, ToolCallFields } from "../protocol";

/** Tool kinds agents use to ask the user something rather than to run a tool. */
const ASKING = new Set(["switch_mode", "think"]);

/** Tool call ids each session's agent reported through `session/update`. */
export class ReportedTools {
  private readonly ids = new Map<string, Set<string>>();

  /** Record the tool calls an agent update created or touched. */
  note(e: DomainEvent): void {
    if (e.t !== "tool.upsert" && e.t !== "tool.content") return;
    let set = this.ids.get(e.sessionId);
    if (!set) this.ids.set(e.sessionId, (set = new Set()));
    set.add(e.toolCallId);
  }

  has(sessionId: string, toolCallId: string): boolean {
    return this.ids.get(sessionId)?.has(toolCallId) ?? false;
  }

  forget(sessionId: string): void {
    this.ids.delete(sessionId);
  }
}

/**
 * The tool events of one permission request: `open` goes out before the
 * card shows, `close(answer)` once it is answered (either may be undefined).
 */
export function subjectTool(
  reported: ReportedTools,
  sessionId: string,
  toolCallId: string,
  patch: Patch<ToolCallFields>,
): { open?: DomainEvent; close(answer: PermissionAnswer, options: readonly PermissionOption[]): DomainEvent | undefined } {
  const known = reported.has(sessionId, toolCallId);
  if (!known && ASKING.has(patch.kind ?? "") && !patch.locations?.length) return { close: () => undefined };
  return {
    open: { t: "tool.upsert", sessionId, toolCallId, patch },
    close: (answer, options) => {
      if (known || reported.has(sessionId, toolCallId)) return undefined;
      const chosen = answer.outcome === "selected" ? options.find((o) => o.optionId === answer.optionId) : undefined;
      if (chosen?.kind.startsWith("allow")) return undefined;
      return { t: "tool.upsert", sessionId, toolCallId, patch: { status: "cancelled" } };
    },
  };
}
