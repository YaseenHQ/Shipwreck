/*
 * What the webview renders: the 0.2.0 transcript entries, plus the one
 * translation from the 0.1.x host messages into them. Everything legacy
 * enters the store through `legacyEntry` and the slice converters here, so
 * Phase C deletes this half of the file and nothing else.
 */
import type {
  BlobRef,
  ChangedFile,
  ConfigOption,
  DiffChange,
  ElicitationSchema,
  Entry,
  EntryKey,
  Part,
  PermissionSubject,
  ToolContentView,
  ToolStatus,
} from "../src/protocol/domain";
import type { AuthMethod } from "../src/protocol/agent";
import type { SessionSlice } from "../src/protocol/view";
import type {
  AuthMethodInfo,
  ChatEntry,
  ConfigOptionInfo,
  Part as LegacyPart,
  SessionMeta,
  ToolCallContentState,
} from "../src/types";

/** A transcript row as the webview keeps it. `streaming` is set only by legacy hosts. */
export type ViewEntry = Entry & { streaming?: boolean };
/** The entry of one kind; messages and thoughts share a member, so this narrows it. */
export type EntryOf<K extends Entry["kind"]> = ViewEntry extends infer E
  ? E extends { kind: infer X }
    ? K extends X
      ? E & { kind: K }
      : never
    : never
  : never;
export type { EntryKey };

/** Out-of-line data a view can show: a patch from the host, or a 0.1.x inline diff kept locally. */
export type BlobValue = { kind: "patch"; text: string } | { kind: "texts"; path: string; oldText: string | null; newText: string };

/* ---------------- legacy entries ---------------- */

/*
 * 0.1.x diffs carry both texts inline. They stay in the webview under a
 * local ref, one per distinct diff: every upsert of a tool call is a fresh
 * copy, so a diff is found again by its content and keeps its ref (and the
 * view its loaded body). Least recently used first, bounded by characters.
 */
type Texts = Extract<BlobValue, { kind: "texts" }>;
interface LocalBlob {
  ref: BlobRef;
  value: Texts;
}
export const LOCAL_BLOB_PREFIX = "local:";
const LOCAL_CHARS = 16_000_000;
const localBlobs = new Map<string, LocalBlob>();
/* Ref ids by new text: the cheap first key of a lookup. */
const localByNewText = new Map<string, string[]>();
let localChars = 0;
let localSeq = 0;

const textsChars = (v: Texts) => v.path.length + (v.oldText?.length ?? 0) + v.newText.length;

function touch(id: string): LocalBlob | undefined {
  const b = localBlobs.get(id);
  if (b) {
    localBlobs.delete(id);
    localBlobs.set(id, b);
  }
  return b;
}

function localRef(path: string, oldText: string | null, newText: string): BlobRef {
  const ids = localByNewText.get(newText);
  const same = ids?.find((id) => {
    const v = localBlobs.get(id)!.value;
    return v.path === path && v.oldText === oldText;
  });
  if (same) return touch(same)!.ref;
  const id = `${LOCAL_BLOB_PREFIX}${++localSeq}`;
  const value: Texts = { kind: "texts", path, oldText, newText };
  const ref = { id, bytes: (oldText?.length ?? 0) + newText.length };
  localBlobs.set(id, { ref, value });
  localChars += textsChars(value);
  if (ids) ids.push(id);
  else localByNewText.set(newText, [id]);
  // Old diffs are only reachable through entries scrolled far back; the newest always stays.
  while (localChars > LOCAL_CHARS && localBlobs.size > 1) {
    const [oldest, b] = localBlobs.entries().next().value as [string, LocalBlob];
    localBlobs.delete(oldest);
    localChars -= textsChars(b.value);
    const rest = localByNewText.get(b.value.newText)!.filter((x) => x !== oldest);
    if (rest.length) localByNewText.set(b.value.newText, rest);
    else localByNewText.delete(b.value.newText);
  }
  return ref;
}

export function localBlob(ref: BlobRef): BlobValue | undefined {
  return ref.id.startsWith(LOCAL_BLOB_PREFIX) ? touch(ref.id)?.value : undefined;
}

/* Lines with their terminators, as the diff library splits them: "a" and "a\n" differ. */
function splitLines(text: string): string[] {
  return text ? text.split(/(?<=\n)/) : [];
}

/* Beyond this many edits the counts fall back to the changed span, like a full rewrite. */
const MAX_EDITS = 4000;

/**
 * Lines added and removed by a minimal line diff (Myers). Every minimal diff
 * has the same counts, so this matches the diff library the host and the diff
 * view use, without loading it up front.
 */
export function lineDiffStats(oldText: string, newText: string): { add: number; del: number } {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo] === b[lo]) lo++;
  let ea = a.length;
  let eb = b.length;
  while (ea > lo && eb > lo && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const n = ea - lo;
  const m = eb - lo;
  if (!n || !m) return { add: m, del: n };
  const max = Math.min(n + m, MAX_EDITS);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  for (let d = 0; d <= max; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[lo + x] === b[lo + y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return { add: (d + m - n) / 2, del: (d - m + n) / 2 };
    }
  }
  return { add: m, del: n };
}

/* Stats of the same diff are asked for on every upsert of its tool call; keep the last few. */
const statsCache = new Map<string, { oldText: string | null; stats: { add: number; del: number } }>();

function legacyDiffStats(oldText: string | null | undefined, newText: string): { add: number; del: number } {
  const hit = statsCache.get(newText);
  if (hit && hit.oldText === (oldText ?? null)) return hit.stats;
  const stats = lineDiffStats(oldText ?? "", newText);
  statsCache.set(newText, { oldText: oldText ?? null, stats });
  if (statsCache.size > 64) statsCache.delete(statsCache.keys().next().value as string);
  return stats;
}

function legacyContent(c: ToolCallContentState): ToolContentView {
  switch (c.type) {
    case "content":
      return { type: "content", part: c.content };
    case "terminal":
      return { type: "terminal", terminalId: c.terminalId };
    case "diff": {
      const ref = localRef(c.path, c.oldText ?? null, c.newText);
      const change: DiffChange = { operation: c.oldText == null ? "add" : "modify", path: c.path, fileType: "text" };
      return { type: "diff", changes: [change], patchRef: ref, stats: legacyDiffStats(c.oldText, c.newText) };
    }
  }
}

const TOOL_STATUS = new Set<ToolStatus>(["pending", "in_progress", "completed", "failed", "cancelled", "paused"]);

function legacyStatus(s: string | undefined): ToolStatus {
  return s && TOOL_STATUS.has(s as ToolStatus) ? (s as ToolStatus) : "pending";
}

/* 0.1.x parts are content blocks; resource parts may also carry editor badges (`fileContext`). */
function parts(p: LegacyPart[]): Part[] {
  return p;
}

/** A 0.1.x entry in the 0.2.0 shape. Its key is its legacy id, which the legacy messages address. */
export function legacyEntry(e: ChatEntry): ViewEntry {
  const base = { key: e.id, ts: e.ts };
  switch (e.kind) {
    case "user":
      return { ...base, kind: "user_message", messageId: e.id, parts: parts(e.parts) };
    case "agent":
      return { ...base, kind: "agent_message", messageId: e.id, parts: parts(e.parts), streaming: e.streaming };
    case "thought":
      return { ...base, kind: "agent_thought", messageId: e.id, parts: parts(e.parts), streaming: e.streaming };
    case "tool": {
      const t = e.tool;
      return {
        ...base,
        kind: "tool_call",
        toolCallId: t.toolCallId,
        name: t.name,
        title: t.title ?? t.name ?? "Tool call",
        toolKind: t.kind,
        status: legacyStatus(t.status),
        locations: t.locations,
        content: (t.content ?? []).map(legacyContent),
        rawInput: t.rawInput,
        rawOutput: t.rawOutput,
        canCancel: false,
      };
    }
    case "plan":
      return {
        ...base,
        kind: "plan",
        planId: e.planId ?? e.id,
        body: {
          type: "items",
          items: e.entries.map((i) => ({ content: i.content, priority: i.priority ?? "medium", status: i.status ?? "pending" })),
        },
      };
    case "notice":
      return {
        ...base,
        kind: "notice",
        level: e.severity === "error" || e.severity === "warning" ? e.severity : "info",
        text: e.title,
        description: e.description ?? undefined,
      };
    case "marker":
      return { ...base, kind: "marker", text: e.text, state: e.state, summary: e.summary };
    case "handoff":
      return { ...base, kind: "handoff", toAgentId: e.toAgentId, fromAgents: e.fromAgents, included: e.included, omitted: e.omitted, text: e.text };
    case "permission": {
      const t = e.toolCall;
      const subject: PermissionSubject = e.command
        ? { type: "command", command: e.command, cwd: "", toolCallId: t.toolCallId }
        : { type: "tool_call", toolCallId: t.toolCallId, patch: { title: t.title, kind: t.kind, locations: t.locations } };
      return {
        ...base,
        kind: "permission",
        requestId: e.requestKey,
        title: t.title ?? t.name ?? "Tool call",
        description: e.description,
        subject,
        options: e.options,
        toolCallId: t.toolCallId,
        outcome:
          e.state === "pending"
            ? undefined
            : e.state === "selected" && e.selectedOptionId
              ? { outcome: "selected", optionId: e.selectedOptionId }
              : { outcome: "cancelled" },
      };
    }
    case "elicitation":
      return {
        ...base,
        kind: "elicitation",
        requestId: e.id,
        mode: e.mode === "url" ? "url" : "form",
        message: e.message,
        url: e.url,
        elicitationId: e.elicitationId,
        schema: e.schema ? ({ ...e.schema, type: "object", properties: e.schema.properties ?? {} } as ElicitationSchema) : undefined,
        outcome: e.state === "pending" ? undefined : e.state,
      };
    case "changes": {
      const reverted = new Set(e.reverted ?? []);
      const files: ChangedFile[] = e.files.map((f) => ({
        path: f.path,
        operation: f.created ? "add" : "modify",
        add: f.add,
        del: f.del,
        attribution: "session",
        state: reverted.has(f.path) ? "reverted" : f.kept ? "kept" : "pending",
      }));
      return { ...base, kind: "changes", turnId: e.id, files };
    }
  }
}

/* ---------------- 0.2.0 slices -> the shapes the composer reads ---------------- */

function flattenOption(o: ConfigOption): ConfigOptionInfo {
  const info: ConfigOptionInfo = {
    id: o.configId,
    name: o.name,
    description: o.description,
    category: o.category,
    type: o.type,
    currentValue: o.currentValue,
  };
  if (o.type === "select") {
    info.options = o.options.flatMap((x) =>
      "groupId" in x
        ? x.options.map((y) => ({ value: y.value, name: y.name, description: y.description, group: x.name, groupId: x.groupId }))
        : [{ value: x.value, name: x.name, description: x.description }],
    );
  }
  return info;
}

/** The session slice as the composer and model picker read it. */
export function sessionMeta(s: SessionSlice): SessionMeta {
  const u = s.usage;
  return {
    sessionId: s.sessionId,
    agentId: s.agentId,
    title: s.title,
    cwd: s.cwd,
    modes: null,
    configOptions: s.configOptions.map(flattenOption),
    availableCommands: s.commands,
    usage: u && typeof u.used === "number" && typeof u.size === "number" ? { used: u.used, size: u.size, cost: u.cost ?? null } : null,
    busy: s.state !== "idle",
    createdAt: s.createdAt,
    restored: s.restored,
  };
}

export function authMethodInfo(m: AuthMethod): AuthMethodInfo {
  return { id: m.methodId, name: m.name, description: m.description, type: m.type };
}
