/*
 * What each agent version reported last time (protocol, capabilities, auth
 * methods, models), kept in `globalState` so the UI renders before the agent
 * starts and a known v2 agent skips the probe. Keyed by `agentId@version`.
 */
import type { AgentProfile, ProfileCachePort } from "../protocol";
import type { MementoLike } from "./util";

const KEY = "shipwreck.agentProfiles";
const MAX_ENTRIES = 64;

/** The cache key for an agent version; custom agents have no version. */
export const profileKey = (agentId: string, version: string | undefined): string => `${agentId}@${version ?? "custom"}`;

export class ProfileCache implements ProfileCachePort {
  constructor(
    private readonly state: MementoLike,
    private readonly max = MAX_ENTRIES,
  ) {}

  private all(): Record<string, AgentProfile> {
    return this.state.get<Record<string, AgentProfile>>(KEY, {});
  }

  get(key: string): AgentProfile | undefined {
    return this.all()[key];
  }

  async set(key: string, profile: AgentProfile): Promise<void> {
    const next = { ...this.all(), [key]: profile };
    // Keep the most recently checked profiles; old versions age out after updates.
    const keys = Object.keys(next).sort((a, b) => next[b].checkedAt - next[a].checkedAt);
    for (const k of keys.slice(this.max)) delete next[k];
    await this.state.update(KEY, next);
  }

  async delete(key: string): Promise<void> {
    const all = this.all();
    if (!(key in all)) return;
    const { [key]: _gone, ...rest } = all;
    await this.state.update(KEY, rest);
  }
}
