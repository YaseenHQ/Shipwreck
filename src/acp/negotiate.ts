/**
 * Version negotiation on one stream (plan 3.5, O6):
 *
 * - Cached v2: initialize straight through the SDK v2 client (1 initialize).
 *   If the agent no longer speaks v2, forget the profile and probe.
 * - Otherwise, probe: one hybrid initialize asking for 2 that a v1 agent
 *   also accepts. Answer 1 → v1 client on that result (1 initialize).
 *   Answer 2 → v2 client, which repeats initialize as the spec allows
 *   (2 initializes). A v2-only agent that rejects the v1-shaped probe
 *   (-32022, -32602) or an unparseable answer → plain v1 initialize on the
 *   same process.
 * - Any other error (auth, crash, timeout) is surfaced, never masked by a
 *   fallback, and an unknown version is refused.
 */
import type { ProtocolVersion } from "../protocol";
import { ChannelClosedError, type Channel, type Message } from "./channel";
import { v1ClientCapabilities } from "./v1/client";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Codes meaning "not this protocol shape": the agent may still speak v1. */
export const FALLBACK_CODES = new Set([-32022, -32602]);

export class NegotiationError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "NegotiationError";
  }
}

export interface Negotiator<C> {
  channel: Channel;
  /** SDK v2 client on a fresh view; repeats or performs initialize. */
  v2(signal: AbortSignal): Promise<C>;
  /** SDK v1 client; `initialized` is the probe's result when it already selected 1. */
  v1(initialized: unknown, signal: AbortSignal): Promise<C>;
  /** A fresh process when the old one closed its stream after rejecting the probe. */
  respawn?(): Promise<Negotiator<C>>;
  /** The profile said v2 but the agent disagreed. */
  forgetProfile?(): void;
  clientInfo: { name: string; title?: string; version: string };
  fs: boolean;
  signal: AbortSignal;
}

/** The hybrid probe: v2's `info`/`capabilities` plus v1's `clientInfo`/`clientCapabilities`. */
export function probeRequest(id: string, clientInfo: { name: string; title?: string; version: string }, fs: boolean): Message & { id: string } {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: 2,
      info: clientInfo,
      capabilities: { auth: { terminal: {} }, elicitation: { form: {}, url: {} } },
      clientInfo,
      clientCapabilities: v1ClientCapabilities(fs),
    },
  } as Message & { id: string };
}

/** True when an initialize failure means "try v1", not "something is wrong". */
function isShapeMismatch(e: unknown, ch: Channel): boolean {
  if (ch.ended || e instanceof ChannelClosedError) return false;
  if (isObj(e) && e.name === "AbortError") return false;
  const code = isObj(e) && typeof e.code === "number" ? e.code : undefined;
  if (code !== undefined) return FALLBACK_CODES.has(code);
  // No JSON-RPC code: a response the SDK could not parse, or a version other than 2.
  return true;
}

export async function negotiate<C>(n: Negotiator<C>, cached: ProtocolVersion | undefined): Promise<{ client: C; protocol: ProtocolVersion }> {
  if (cached === 2) {
    try {
      return { client: await n.v2(n.signal), protocol: 2 };
    } catch (e) {
      if (n.signal.aborted || !isShapeMismatch(e, n.channel)) throw e;
      n.forgetProfile?.();
    }
  }
  return probe(n);
}

async function probe<C>(n: Negotiator<C>): Promise<{ client: C; protocol: ProtocolVersion }> {
  const res = (await n.channel.exchange(probeRequest("shipwreck-probe", n.clientInfo, n.fs), n.signal)) as Obj;
  if (isObj(res.error)) {
    const code = typeof res.error.code === "number" ? res.error.code : undefined;
    if (code === undefined || !FALLBACK_CODES.has(code)) {
      throw new NegotiationError(String(res.error.message ?? "initialize failed"), code, res.error.data);
    }
    return plainV1(n);
  }
  const version = isObj(res.result) ? res.result.protocolVersion : undefined;
  if (typeof version !== "number") return plainV1(n);
  if (version === 2) return { client: await n.v2(n.signal), protocol: 2 };
  if (version === 1) return { client: await n.v1(res.result, n.signal), protocol: 1 };
  throw new NegotiationError(`The agent selected ACP version ${version}; Shipwreck speaks 1 and 2`, -32022);
}

async function plainV1<C>(n: Negotiator<C>): Promise<{ client: C; protocol: ProtocolVersion }> {
  let target = n;
  if (n.channel.ended) {
    if (!n.respawn) throw new ChannelClosedError();
    target = await n.respawn();
  }
  return { client: await target.v1(undefined, n.signal), protocol: 1 };
}
