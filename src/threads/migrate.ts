/**
 * One-way migration of 0.1.x threads (a JSON array of `ChatEntry` per
 * thread, images in a side folder) to the 0.2.0 entry model. The old file
 * is renamed to `.bak` and removed after the next successful open.
 */
import { createTwoFilesPatch } from "diff";
import * as crypto from "crypto";
import * as fsp from "fs/promises";
import * as path from "path";
import type { ChangedFile, ElicitationSchema, Entry, Part, PermissionAnswer, ToolContentView, ToolStatus } from "../protocol";
import type { ChatEntry, ToolCallContentState } from "../types";
import { lineStats } from "../diffstats";

/** File name rule shared with the 0.1.x store. */
export const fileSafe = (id: string) => id.replace(/[^\w.-]/g, "_");

export function legacyThreadFile(dir: string, threadId: string): string {
  return path.join(dir, "threads", `${fileSafe(threadId)}.json`);
}

type PutBlob = (data: string, mimeType?: string) => Promise<{ id: string; bytes: number; mimeType?: string }>;

/** Reads a 0.1.x thread with its images; undefined when there is none. */
export async function readLegacyThread(dir: string, threadId: string): Promise<ChatEntry[] | undefined> {
  const file = legacyThreadFile(dir, threadId);
  let entries: ChatEntry[];
  try {
    entries = JSON.parse(await fsp.readFile(file, "utf8")) as ChatEntry[];
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  const images: Record<string, unknown>[] = [];
  JSON.stringify(entries, (_k, v: unknown) => {
    const o = v as Record<string, unknown> | null;
    if (o && o.type === "image" && typeof o.imageRef === "string") images.push(o);
    return v;
  });
  for (const part of images) {
    const ref = part.imageRef as string;
    delete part.imageRef;
    try {
      if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error("bad ref");
      const data = JSON.parse(await fsp.readFile(path.join(`${file}.images`, `${ref}.json`), "utf8")) as unknown;
      if (typeof data !== "string" || crypto.createHash("sha256").update(data).digest("hex") !== ref) throw new Error("corrupt");
      part.data = data;
    } catch {
      for (const k of Object.keys(part)) delete part[k];
      Object.assign(part, { type: "text", text: "[Image unavailable]" });
    }
  }
  return entries;
}

/** Keeps the old file until the new journal has opened once. */
export async function retireLegacyThread(dir: string, threadId: string): Promise<void> {
  const file = legacyThreadFile(dir, threadId);
  await fsp.rename(file, `${file}.bak`).catch(() => undefined);
}

export async function removeLegacyBackup(dir: string, threadId: string): Promise<void> {
  const file = legacyThreadFile(dir, threadId);
  await fsp.rm(`${file}.bak`, { force: true }).catch(() => undefined);
  await fsp.rm(`${file}.images`, { recursive: true, force: true }).catch(() => undefined);
}

const TOOL_STATUS: readonly string[] = ["pending", "in_progress", "completed", "failed", "cancelled", "paused"];

/** Converts 0.1.x entries; diff bodies go to blobs through `putBlob`. */
export async function migrateEntries(entries: ChatEntry[], putBlob: PutBlob): Promise<Entry[]> {
  const out: Entry[] = [];
  for (const e of entries) {
    const key = `${kindOf(e)}:${e.id}`;
    const base = { key, ts: e.ts };
    switch (e.kind) {
      case "user":
        out.push({ ...base, kind: "user_message", messageId: e.id, parts: e.parts as Part[] });
        break;
      case "agent":
        out.push({ ...base, kind: "agent_message", messageId: e.id, parts: e.parts as Part[] });
        break;
      case "thought":
        out.push({ ...base, kind: "agent_thought", messageId: e.id, parts: e.parts as Part[] });
        break;
      case "tool": {
        const t = e.tool;
        const content: ToolContentView[] = [];
        for (const c of t.content ?? []) content.push(await toolContent(c, putBlob));
        out.push({
          ...base,
          kind: "tool_call",
          toolCallId: t.toolCallId,
          ...(t.name ? { name: t.name } : {}),
          title: t.title ?? t.name ?? "",
          ...(t.kind ? { toolKind: t.kind } : {}),
          status: (TOOL_STATUS.includes(t.status ?? "") ? t.status : "completed") as ToolStatus,
          ...(t.locations ? { locations: t.locations } : {}),
          content,
          ...(t.rawInput !== undefined ? { rawInput: t.rawInput } : {}),
          ...(t.rawOutput !== undefined ? { rawOutput: t.rawOutput } : {}),
          canCancel: false,
        });
        break;
      }
      case "plan":
        out.push({
          ...base,
          kind: "plan",
          planId: e.planId ?? e.id,
          body: {
            type: "items",
            items: e.entries.map((i) => ({ content: i.content, priority: i.priority ?? "medium", status: i.status ?? "pending" })),
          },
        });
        break;
      case "notice":
        out.push({
          ...base,
          kind: "notice",
          level: e.severity === "error" || e.severity === "warning" ? e.severity : "info",
          text: e.title,
          ...(e.description ? { description: e.description } : {}),
        });
        break;
      case "marker":
        out.push({ ...base, kind: "marker", text: e.text, ...(e.state ? { state: e.state } : {}), ...(e.summary ? { summary: e.summary } : {}) });
        break;
      case "handoff":
        out.push({
          ...base,
          kind: "handoff",
          toAgentId: e.toAgentId,
          fromAgents: e.fromAgents,
          included: e.included,
          omitted: e.omitted,
          text: e.text,
        });
        break;
      case "permission": {
        // A request still pending in a saved thread can no longer be answered.
        const outcome: PermissionAnswer =
          e.state === "selected" && e.selectedOptionId ? { outcome: "selected", optionId: e.selectedOptionId } : { outcome: "cancelled" };
        out.push({
          ...base,
          kind: "permission",
          requestId: e.requestKey,
          title: e.toolCall.title ?? e.toolCall.name ?? "Permission",
          ...(e.description ? { description: e.description } : {}),
          ...(e.command ? { subject: { type: "command", command: e.command, cwd: "" } } : {}),
          options: e.options,
          toolCallId: e.toolCall.toolCallId,
          outcome,
        });
        break;
      }
      case "elicitation":
        out.push({
          ...base,
          kind: "elicitation",
          requestId: e.id,
          mode: e.mode === "url" ? "url" : "form",
          message: e.message,
          ...(e.schema ? { schema: { type: "object", ...e.schema, properties: e.schema.properties ?? {} } as ElicitationSchema } : {}),
          ...(e.url ? { url: e.url } : {}),
          ...(e.elicitationId ? { elicitationId: e.elicitationId } : {}),
          outcome: e.state === "pending" ? "cancelled" : e.state,
        });
        break;
      case "changes":
        out.push({
          ...base,
          kind: "changes",
          turnId: e.id,
          files: e.files.map(
            (f): ChangedFile => ({
              path: f.path,
              operation: f.created ? "add" : "modify",
              add: f.add,
              del: f.del,
              attribution: "session",
              state: e.reverted?.includes(f.path) ? "reverted" : f.kept ? "kept" : "pending",
            }),
          ),
        });
        break;
      default:
        break;
    }
  }
  return out;
}

function kindOf(e: ChatEntry): string {
  switch (e.kind) {
    case "user":
      return "user_message";
    case "agent":
      return "agent_message";
    case "thought":
      return "agent_thought";
    case "tool":
      return "tool_call";
    default:
      return e.kind;
  }
}

async function toolContent(c: ToolCallContentState, putBlob: PutBlob): Promise<ToolContentView> {
  switch (c.type) {
    case "content":
      return { type: "content", part: c.content as Part };
    case "terminal":
      // 0.1.x kept the output inline; it survives as text, out of line when long.
      return c.output ? { type: "content", part: { type: "text", text: c.output } } : { type: "terminal", terminalId: c.terminalId };
    case "diff": {
      const patch = createTwoFilesPatch(c.path, c.path, c.oldText ?? "", c.newText, "", "", { context: 3 });
      const patchRef = await putBlob(patch, "text/x-diff");
      return {
        type: "diff",
        changes: [{ operation: c.oldText == null ? "add" : "modify", path: c.path }],
        patchRef,
        stats: lineStats(c.oldText, c.newText),
      };
    }
    default:
      return { type: "unsupported", originalType: (c as { type: string }).type };
  }
}
