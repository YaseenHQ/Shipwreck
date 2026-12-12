/*
 * What the webview renders: the transcript entries, and the session and
 * auth slices in the shapes the composer and model picker read.
 */
import type { ConfigOption, Entry, EntryKey } from "../src/protocol/domain";
import type { AuthMethod } from "../src/protocol/agent";
import type { SessionSlice } from "../src/protocol/view";
import type { AuthMethodInfo, ConfigOptionInfo, SessionMeta } from "../src/types";

/** A transcript row as the webview keeps it. */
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

/** Out-of-line data a view can show: a patch from the host. */
export type BlobValue = { kind: "patch"; text: string };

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
