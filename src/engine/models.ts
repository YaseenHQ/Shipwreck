/**
 * Model lists per agent version, for the model picker.
 *
 * Lists come only from real session setup data and config updates; nothing
 * is probed. They persist per `agentId@version` through ProfileCachePort, so
 * the picker renders before the agent starts. Replaces src/agentModels.ts.
 */

import type { AgentModels } from "../types";
import type { AgentCaps, AgentProfile, AuthMethod, ConfigOption, ConfigSelectOption, ProfileCachePort, ProtocolVersion } from "../protocol";

type SelectOption = Extract<ConfigOption, { type: "select" }>;
type ModelList = NonNullable<AgentProfile["models"]>;

/** The session option that selects the model, if any. */
export function modelOption(options: readonly ConfigOption[] | undefined): SelectOption | undefined {
  return options?.find((o): o is SelectOption => o.category === "model" && o.type === "select");
}

/** Flat select values; grouped values carry their group's name. */
export function flattenSelect(o: SelectOption): ModelList["values"] {
  const out: ModelList["values"] = [];
  const one = (v: ConfigSelectOption, group?: string) =>
    out.push({ value: v.value, name: v.name, ...(v.description ? { description: v.description } : {}), ...(group ? { group } : {}) });
  for (const item of o.options) {
    if ("groupId" in item) for (const v of item.options) one(v, item.name);
    else one(item);
  }
  return out;
}

export function profileKey(agentId: string, version?: string): string {
  return `${agentId}@${version ?? ""}`;
}

export interface AgentRef {
  agentId: string;
  version?: string;
}

/** What a running client reports about itself; needed to create a profile that does not exist yet. */
export interface ClientFacts {
  protocol: ProtocolVersion;
  caps: AgentCaps;
  authMethods: AuthMethod[];
}

export class ModelCatalog {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly profiles: ProfileCachePort | undefined,
    private readonly now: () => number,
  ) {}

  onDidChange(cb: () => void): { dispose(): void } {
    this.listeners.add(cb);
    return { dispose: () => void this.listeners.delete(cb) };
  }

  /** The last known list for an agent version, in the picker's shape. */
  get(agent: AgentRef): AgentModels | undefined {
    const p = this.profiles?.get(profileKey(agent.agentId, agent.version));
    if (!p) return undefined;
    const m = p.models;
    return {
      agentId: agent.agentId,
      status: "ready",
      ...(m ? { configId: m.configId, currentValue: m.currentValue, preferredValue: m.currentValue } : {}),
      models: m?.values ?? [],
      checkedAt: p.checkedAt,
    };
  }

  list(agents: readonly AgentRef[]): AgentModels[] {
    return agents.map((a) => this.get(a)).filter((m): m is AgentModels => !!m);
  }

  /**
   * A session of this agent reported its options. A brand-new session
   * (`fresh`) without a model option means the agent offers no choice; a
   * resumed one may simply not repeat its options, so the list is kept.
   */
  async note(agent: AgentRef, options: readonly ConfigOption[], facts: ClientFacts, o: { fresh: boolean }): Promise<void> {
    if (!this.profiles) return;
    const opt = modelOption(options);
    if (!opt && !o.fresh) return;
    const key = profileKey(agent.agentId, agent.version);
    const prev = this.profiles.get(key);
    const models: ModelList | undefined = opt
      ? { configId: opt.configId, values: flattenSelect(opt), currentValue: opt.currentValue }
      : undefined;
    if (prev && JSON.stringify(prev.models) === JSON.stringify(models)) return;
    const next: AgentProfile = {
      ...(prev ?? { protocol: facts.protocol, caps: facts.caps, authMethods: facts.authMethods }),
      checkedAt: this.now(),
    };
    if (models) next.models = models;
    else delete next.models;
    await this.profiles.set(key, next);
    for (const cb of this.listeners) cb();
  }
}
