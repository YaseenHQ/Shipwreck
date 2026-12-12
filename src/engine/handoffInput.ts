/**
 * Handoff input: when a thread moves to another agent, the new agent gets a
 * budgeted summary of what it has not seen, plus a link to the full
 * transcript. Works on the 0.2.0 Entry model; replaces the ChatEntry-based
 * builder for engine callers.
 *
 * Which agent produced an entry follows from the transcript itself: entries
 * belong to the thread's first agent until a `handoff` entry names the next.
 */

import type { ContentBlock, Entry, Part } from "../protocol";

export const HANDOFF_BUDGET_BYTES = 64_000;

export interface HandoffInput {
  text: string;
  included: number;
  omitted: number;
  /** Agents whose work is summarized, in order of appearance. */
  agents: string[];
}

export interface HandoffOptions {
  /** Agent of the entries before the first handoff entry. */
  firstAgentId?: string;
  agentName: (agentId: string) => string;
  budgetBytes?: number;
  /** Index of the first entry the new agent has not seen. Earlier entries only attribute agents. */
  since?: number;
}

interface Item {
  kind: "user" | "agent" | "tool" | "plan";
  header: string;
  lines: string[];
  agentId?: string;
}

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).length;

function textOf(parts: readonly Part[]): string {
  return parts
    .map((p) => (p.type === "text" ? p.text : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

const shortPath = (p: string) => p.split(/[\\/]/).slice(-2).join("/");

function itemize(entries: readonly Entry[], o: HandoffOptions): Item[] {
  const items: Item[] = [];
  let agentId = o.firstAgentId;
  entries.forEach((e, i) => {
    if (e.kind === "handoff") {
      agentId = e.toAgentId;
      return;
    }
    if (i < (o.since ?? 0) || e.sessionId) return; // already seen, or subagent traffic
    switch (e.kind) {
      case "user_message": {
        const text = textOf(e.parts);
        if (text) items.push({ kind: "user", header: "User", lines: [text] });
        break;
      }
      case "agent_message": {
        const text = textOf(e.parts);
        if (text) items.push({ kind: "agent", header: agentId ? o.agentName(agentId) : "Assistant", lines: [text], agentId });
        break;
      }
      case "tool_call": {
        let line = `- ${e.toolKind ?? "tool"} ${e.title || e.name || ""}`.trimEnd();
        const loc = e.locations?.[0]?.path;
        if (loc) line += ` ${shortPath(loc)}`;
        let add = 0;
        let del = 0;
        let diffs = 0;
        for (const c of e.content) {
          if (c.type !== "diff") continue;
          diffs++;
          add += c.stats.add;
          del += c.stats.del;
        }
        if (diffs) line += ` (+${add} −${del})`;
        line += ` → ${e.status}`;
        const prev = items[items.length - 1];
        if (prev && (prev.kind === "agent" || prev.kind === "tool")) prev.lines.push(line);
        else items.push({ kind: "tool", header: "Tools", lines: [line], agentId });
        break;
      }
      case "plan":
        items.push({
          kind: "plan",
          header: "Plan",
          lines: e.body.type === "items" ? e.body.items.map((p) => `- [${p.status}] ${p.content}`) : [e.body.markdown],
          agentId,
        });
        break;
      default:
        break; // thoughts, cards, notices, markers and the rest carry no context worth the budget
    }
  });
  return items;
}

const fmt = (i: Item) => `### ${i.header}\n${i.lines.join("\n")}`;

/** The budgeted handoff block, or null when nothing is worth handing over. */
export function buildHandoffInput(entries: readonly Entry[], o: HandoffOptions): HandoffInput | null {
  const budget = o.budgetBytes ?? HANDOFF_BUDGET_BYTES;
  const items = itemize(entries, o);
  if (!items.length) return null;

  const keep = new Set<number>();
  let used = 0;
  // The first user message always goes: it states the task.
  const firstUser = items.findIndex((i) => i.kind === "user");
  if (firstUser >= 0) {
    keep.add(firstUser);
    used += bytes(fmt(items[firstUser]));
  }
  // Newest first, whole items that fit.
  let truncated: { idx: number; text: string } | undefined;
  let newer = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    const text = fmt(items[i]);
    const b = bytes(text);
    if (used + b <= budget) {
      keep.add(i);
      used += b;
      if (i > firstUser) newer++;
    } else if (i === items.length - 1 && newer === 0) {
      // The newest item alone is over budget: keep its first half.
      let cut = text;
      while (bytes(cut) > budget / 2 && cut.length > 0) cut = cut.slice(0, -256);
      truncated = { idx: i, text: `${cut}\n… [truncated — see transcript]` };
      keep.add(i);
      break;
    }
  }

  const kept = [...keep].sort((a, b) => a - b);
  const omitted = items.length - kept.length;
  const agents = [...new Set(items.map((i) => i.agentId).filter((x): x is string => !!x))];
  const names = agents.map(o.agentName);
  const parts = [
    `Context from earlier in this thread${names.length ? ` (with ${names.join(", ")})` : ""}. This is background — the user's new request follows after it.`,
  ];
  kept.forEach((idx, k) => {
    if (k === 1 && omitted > 0) {
      parts.push(`[… ${omitted} earlier item${omitted === 1 ? "" : "s"} omitted — the full transcript is attached]`);
    }
    parts.push(truncated?.idx === idx ? truncated.text : fmt(items[idx]));
  });
  return { text: parts.join("\n\n"), included: kept.length, omitted, agents };
}

/** The whole thread in the handoff format, with no budget: the attached transcript. */
export function buildTranscript(entries: readonly Entry[], o: Omit<HandoffOptions, "budgetBytes" | "since">): string {
  return itemize(entries, o).map(fmt).join("\n\n");
}

/**
 * What a send carries for a handoff: blocks to put before the user's prompt
 * and the `handoff` entry that marks the switch in the transcript.
 */
export function handoffPrelude(
  h: HandoffInput,
  o: { id: string; toAgentId: string; transcriptUri: string; now: number },
): { blocks: ContentBlock[]; entry: Entry } {
  return {
    blocks: [
      { type: "resource_link", uri: o.transcriptUri, name: "Thread transcript", mimeType: "text/markdown" },
      { type: "text", text: h.text },
    ],
    entry: {
      key: `handoff:${o.id}`,
      kind: "handoff",
      toAgentId: o.toAgentId,
      fromAgents: h.agents,
      included: h.included,
      omitted: h.omitted,
      text: h.text,
      ts: o.now,
    },
  };
}
