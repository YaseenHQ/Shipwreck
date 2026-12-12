/**
 * ACP traffic log: a ring buffer of JSON-RPC frames per agent connection.
 *
 * - `off` costs one comparison per frame.
 * - `messages` records direction, kind, method, id and session, never a body,
 *   so prompt and file content stay out of the log.
 * - `verbose` adds the body, with secrets redacted: `env` and `headers`
 *   values, URL userinfo and credential query parameters.
 *
 * `toTraceEvents` writes the newline-delimited TraceEvent format the ACP
 * trace viewer reads (`.jsons`).
 */
import type { Disposable, TraceFrame, TraceLevel } from "../protocol";

/** TraceFrame plus the additive fields requested for the contract. */
export type TraceRecord = TraceFrame & { session?: string; protocol?: "acp" | "mcp" };

const CAPACITY = 2000;

export class Tracer {
  private level: TraceLevel = "off";
  private ring: TraceRecord[] = [];
  private head = 0;
  private readonly listeners = new Set<(f: TraceRecord) => void>();
  private readonly methods = new Map<string | number, string>();

  constructor(
    private readonly capacity = CAPACITY,
    private readonly now: () => number = Date.now,
  ) {}

  setLevel(level: TraceLevel): void {
    this.level = level;
    if (level === "off") this.methods.clear();
  }

  get enabled(): boolean {
    return this.level !== "off";
  }

  on(cb: (f: TraceRecord) => void): Disposable {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  /** Frames held, oldest first. */
  frames(): TraceRecord[] {
    return this.ring.length < this.capacity ? [...this.ring] : [...this.ring.slice(this.head), ...this.ring.slice(0, this.head)];
  }

  record(dir: "in" | "out", m: unknown, protocol: "acp" | "mcp" = "acp"): void {
    if (this.level === "off" || typeof m !== "object" || m === null) return;
    const msg = m as { id?: string | number; method?: string; params?: unknown; result?: unknown; error?: unknown };
    const hasId = msg.id !== undefined && msg.id !== null;
    let kind: TraceFrame["kind"];
    let method = msg.method;
    if (method !== undefined) {
      kind = hasId ? "request" : "notification";
      // Responses travel the other way; remember which request they answer.
      if (hasId) this.methods.set(`${dir}:${msg.id}`, method);
    } else {
      kind = msg.error !== undefined ? "error" : "response";
      const key = `${dir === "in" ? "out" : "in"}:${msg.id}`;
      method = this.methods.get(key);
      this.methods.delete(key);
    }
    const f: TraceRecord = { ts: this.now(), dir, kind, protocol };
    if (method) f.method = method;
    if (hasId) f.id = msg.id;
    const params = msg.params as { sessionId?: unknown } | undefined;
    if (params && typeof params.sessionId === "string") f.session = params.sessionId;
    if (this.level === "verbose") f.body = redact(method !== undefined && kind !== "response" && kind !== "error" ? msg.params : (msg.error ?? msg.result));
    this.push(f);
  }

  private push(f: TraceRecord): void {
    if (this.ring.length < this.capacity) this.ring.push(f);
    else {
      this.ring[this.head] = f;
      this.head = (this.head + 1) % this.capacity;
    }
    for (const cb of this.listeners) cb(f);
  }
}

/* ---------------- redaction ---------------- */

const REDACTED = "<redacted>";
const SECRET_QUERY = /^(token|access_token|refresh_token|id_token|api[_-]?key|key|secret|client_secret|password|passwd|pwd|sig|signature|auth.*)$/i;

/** Deep copy with secret values replaced. */
export function redact(v: unknown, key?: string): unknown {
  if (key === "env" || key === "headers") return redactPairs(v);
  if (typeof v === "string") return key === "url" || key === "uri" ? redactUrl(v) : v;
  if (Array.isArray(v)) return v.map((x) => redact(x));
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  }
  return v;
}

function redactPairs(v: unknown): unknown {
  if (Array.isArray(v)) {
    return v.map((p) => (typeof p === "object" && p !== null && "name" in p ? { ...(p as object), value: REDACTED } : REDACTED));
  }
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.keys(v).map((k) => [k, REDACTED]));
  return v === undefined ? v : REDACTED;
}

export function redactUrl(s: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return REDACTED;
  }
  if (u.username || u.password) {
    u.username = REDACTED;
    u.password = "";
  }
  for (const k of [...u.searchParams.keys()]) if (SECRET_QUERY.test(k)) u.searchParams.set(k, REDACTED);
  return u.toString();
}

/* ---------------- trace viewer export ---------------- */

/**
 * Newline-delimited TraceEvents (`request` / `response` / `notification`,
 * `ts` in seconds since the first frame). Frames recorded at `messages`
 * carry no params or payload.
 */
export function toTraceEvents(frames: readonly TraceRecord[], names: { client: string; agent: string }): string {
  const t0 = frames[0]?.ts ?? 0;
  const lines: string[] = [];
  for (const f of frames) {
    const [from, to] = f.dir === "out" ? [names.client, names.agent] : [names.agent, names.client];
    const ts = (f.ts - t0) / 1000;
    const session = f.session !== undefined ? { session: f.session } : {};
    if (f.kind === "request") {
      lines.push(JSON.stringify({ type: "request", ts, protocol: f.protocol ?? "acp", from, to, id: f.id, method: f.method, ...session, params: f.body ?? null }));
    } else if (f.kind === "notification") {
      lines.push(JSON.stringify({ type: "notification", ts, protocol: f.protocol ?? "acp", from, to, method: f.method, ...session, params: f.body ?? null }));
    } else {
      const isError = f.kind === "error";
      lines.push(
        JSON.stringify({ type: "response", ts, from, to, id: f.id, is_error: isError, ...(isError ? { error_domain: f.protocol ?? "acp" } : {}), payload: f.body ?? null }),
      );
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
