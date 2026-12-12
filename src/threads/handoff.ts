import type { Entry } from "../protocol";
import type { ChatEntry, Part } from "../types";
import { lineStats } from "../diffstats";

export const HANDOFF_BUDGET_BYTES = 64_000;

export interface HandoffResult {
  text: string;
  included: number;
  omitted: number;
  agents: string[];
}

interface Item {
  kind: "user" | "agent" | "tool" | "plan";
  header: string;
  lines: string[];
  agentId?: string;
}

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).length;

/** Diff stats per (immutable) diff object, so repeated handoffs do not re-diff the same edit. */
const statsMemo = new WeakMap<object, { add: number; del: number }>();
function cachedStats(diff: { oldText?: string | null; newText: string }): { add: number; del: number } {
  let s = statsMemo.get(diff);
  if (!s) {
    s = lineStats(diff.oldText, diff.newText);
    statsMemo.set(diff, s);
  }
  return s;
}

/** The longest prefix of `s` that fits in `max` UTF-8 bytes, in one encoding pass. */
function cutToBytes(s: string, max: number): string {
  const buf = new Uint8Array(max);
  return s.slice(0, enc.encodeInto(s, buf).read);
}

function textParts(parts: Part[] | undefined): string {
  return (parts ?? [])
    .filter((p): p is Extract<Part, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function shortPath(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts.slice(-2).join("/");
}

function itemize(
  entries: ChatEntry[],
  agentName: (id: string) => string,
): Item[] {
  const items: Item[] = [];
  for (const e of entries) {
    switch (e.kind) {
      case "user": {
        const text = textParts(e.parts);
        if (text) items.push({ kind: "user", header: "User", lines: [text] });
        break;
      }
      case "agent": {
        const text = textParts(e.parts);
        if (!text) break;
        const name = e.agentId ? agentName(e.agentId) : "Assistant";
        items.push({ kind: "agent", header: name, lines: [text], agentId: e.agentId });
        break;
      }
      case "tool": {
        const t = e.tool;
        let line = `- ${t.kind ?? "tool"} ${t.title ?? t.name ?? ""}`.trimEnd();
        const loc = t.locations?.[0]?.path;
        if (loc) line += ` ${shortPath(loc)}`;
        const diff = t.content?.find((c) => c.type === "diff");
        if (diff && diff.type === "diff") {
          const s = cachedStats(diff);
          line += ` (+${s.add} −${s.del})`;
        }
        line += ` → ${t.status ?? "done"}`;
        // Fold into the previous agent/tools section when consecutive.
        const prev = items[items.length - 1];
        if (prev && (prev.kind === "agent" || prev.kind === "tool")) {
          prev.lines.push(line);
        } else {
          items.push({ kind: "tool", header: "Tools", lines: [line], agentId: e.agentId });
        }
        break;
      }
      case "plan": {
        items.push({
          kind: "plan",
          header: "Plan",
          lines: e.entries.map(
            (p) => `- [${p.status ?? "pending"}] ${p.content}`,
          ),
          agentId: e.agentId,
        });
        break;
      }
      default:
        break; // thoughts, permissions, elicitations, notices, markers, handoffs
    }
  }
  return items;
}

function fmt(i: Item): string {
  return `### ${i.header}\n${i.lines.join("\n")}`;
}

function gapMarker(n: number): string {
  return `[… ${n} earlier item${n === 1 ? "" : "s"} omitted — the full transcript is attached]`;
}

function render(
  items: Item[],
  kept: { idx: number; text: string }[],
  agentName: (id: string) => string,
): string {
  const names = [
    ...new Set(
      items
        .map((i) => i.agentId)
        .filter((x): x is string => !!x)
        .map(agentName),
    ),
  ];
  const withClause = names.length ? ` (with ${names.join(", ")})` : "";
  const parts = [
    `Context from earlier in this thread${withClause}. This is background — the user's new request follows after it.`,
  ];
  // Every run of omitted items gets its own marker, where it was.
  let next = 0;
  for (const k of kept) {
    if (k.idx > next) parts.push(gapMarker(k.idx - next));
    parts.push(k.text);
    next = k.idx + 1;
  }
  if (items.length > next) parts.push(gapMarker(items.length - next));
  return parts.join("\n\n");
}

/** Build the budgeted handoff block for `entries`, or null when nothing is eligible. */
export function buildHandoff(
  entries: ChatEntry[],
  opts: {
    budgetBytes: number;
    agentName: (id: string) => string;
    currentAgentId: string;
  },
): HandoffResult | null {
  return budgeted(itemize(entries, opts.agentName), opts);
}

/**
 * The same handoff over 0.2.0 transcript entries. Diff stats come from the
 * entries (computed once on ingest); `agentOf` names the agent of a message.
 */
export function buildHandoffFromEntries(
  entries: Entry[],
  opts: {
    budgetBytes: number;
    agentName: (id: string) => string;
    currentAgentId: string;
    agentOf?: (e: Entry) => string | undefined;
  },
): HandoffResult | null {
  return budgeted(itemizeEntries(entries, opts.agentName, opts.agentOf), opts);
}

function budgeted(items: Item[], opts: { budgetBytes: number; agentName: (id: string) => string }): HandoffResult | null {
  if (!items.length) return null;

  const kept: { idx: number; text: string }[] = [];
  const keepIdx = new Set<number>();
  let used = 0;

  // The first user message is always kept.
  const firstUser = items.findIndex((i) => i.kind === "user");
  if (firstUser >= 0) {
    keepIdx.add(firstUser);
    used += bytes(fmt(items[firstUser]));
  }

  // Walk backward from the newest, taking whole items that fit.
  let suffixAdded = 0;
  let truncated: { idx: number; text: string } | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    if (keepIdx.has(i)) continue;
    const text = fmt(items[i]);
    const b = bytes(text);
    if (used + b <= opts.budgetBytes) {
      keepIdx.add(i);
      used += b;
      if (i > firstUser) suffixAdded++;
    } else if (i === items.length - 1 && suffixAdded === 0) {
      // The newest item alone exceeds the budget — keep a truncated half.
      const cut = cutToBytes(text, Math.floor(opts.budgetBytes / 2));
      truncated = {
        idx: i,
        text: `${cut}\n… [truncated — see transcript]`,
      };
      keepIdx.add(i);
      break;
    }
  }

  const keptItems = [...keepIdx].sort((a, b) => a - b);
  for (const i of keptItems) {
    kept.push({ idx: i, text: truncated?.idx === i ? truncated.text : fmt(items[i]) });
  }
  const omitted = items.length - kept.length;
  const agents = [
    ...new Set(items.map((i) => i.agentId).filter((x): x is string => !!x)),
  ];
  return {
    text: render(items, kept, opts.agentName),
    included: kept.length,
    omitted,
    agents,
  };
}

function itemizeEntries(
  entries: Entry[],
  agentName: (id: string) => string,
  agentOf: (e: Entry) => string | undefined = () => undefined,
): Item[] {
  const items: Item[] = [];
  for (const e of entries) {
    switch (e.kind) {
      case "user_message": {
        const text = textParts(e.parts as Part[]);
        if (text) items.push({ kind: "user", header: "User", lines: [text] });
        break;
      }
      case "agent_message": {
        const text = textParts(e.parts as Part[]);
        if (!text) break;
        const agentId = agentOf(e);
        items.push({ kind: "agent", header: agentId ? agentName(agentId) : "Assistant", lines: [text], agentId });
        break;
      }
      case "tool_call": {
        let line = `- ${e.toolKind ?? "tool"} ${e.title || e.name || ""}`.trimEnd();
        const loc = e.locations?.[0]?.path;
        if (loc) line += ` ${shortPath(loc)}`;
        const diffs = e.content.filter((c) => c.type === "diff");
        if (diffs.length) {
          let add = 0;
          let del = 0;
          for (const d of diffs) {
            add += d.stats.add;
            del += d.stats.del;
          }
          line += ` (+${add} −${del})`;
        }
        line += ` → ${e.status}`;
        const prev = items[items.length - 1];
        if (prev && (prev.kind === "agent" || prev.kind === "tool")) prev.lines.push(line);
        else items.push({ kind: "tool", header: "Tools", lines: [line], agentId: agentOf(e) });
        break;
      }
      case "plan":
        items.push({
          kind: "plan",
          header: "Plan",
          lines: e.body.type === "items" ? e.body.items.map((p) => `- [${p.status}] ${p.content}`) : [e.body.markdown],
          agentId: agentOf(e),
        });
        break;
      default:
        break;
    }
  }
  return items;
}

/** The full transcript — every eligible item, no budget, same format. */
export function buildTranscript(
  entries: ChatEntry[],
  agentName: (id: string) => string,
): string {
  const items = itemize(entries, agentName);
  return items.map(fmt).join("\n\n");
}
