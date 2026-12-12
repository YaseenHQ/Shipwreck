/*
 * Agent descriptors for the picker and the catalog, built once and cached
 * until the registry, the installed records, the icons or the custom-agent
 * setting change (`invalidate()` for the setting). Building descriptors
 * fetches nothing: icons are fetched by `showIcons` for the agents a view
 * actually shows.
 */
import type { Disposable, Event } from "../protocol";
import type { AgentDescriptor, CustomAgentConfig } from "../types";
import type { AgentInstaller } from "./agentInstaller";
import type { IconStore } from "./iconStore";
import { currentHost, pickDistribution, type HostInfo } from "./platform";
import { aliasMap, isNewer, type RegistryAgent } from "./registryDoc";
import type { RegistryStore } from "./registryStore";
import { Emitter } from "./util";

/**
 * The 0.2.0 descriptor. The extra fields are requested as additive
 * `AgentDescriptor` fields in `src/types.ts`; until then they travel here.
 */
export interface AgentDescriptorV2 extends AgentDescriptor {
  /** Version of the installed copy; `version` is the registry's latest. */
  installedVersion?: string;
  /** Installed, and the registry's `X.Y.Z` is numerically newer. */
  updateAvailable?: boolean;
  /** Why this agent cannot be installed here ("No build for linux-aarch64-musl"). */
  unavailableReason?: string;
  /** Terms to show before install. */
  licenseUrl?: string;
  /** False when the registry lists no checksum for the download ("No checksum published"). */
  verified?: boolean;
  /** An x86_64 build that runs under emulation on this arm64 machine. */
  emulated?: boolean;
}

export interface CatalogOptions {
  registry: Pick<RegistryStore, "agents" | "bodyHash" | "onDidChange">;
  installer: Pick<AgentInstaller, "records" | "installing" | "onDidChange" | "migrateAliases">;
  icons: Pick<IconStore, "get" | "ensure" | "onDidChange">;
  customAgents: () => CustomAgentConfig[];
  /** `asWebviewUri` for a stored icon file. */
  toIconUri: (fsPath: string) => string;
  host?: HostInfo;
}

export class AgentCatalog {
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;
  private cache: AgentDescriptorV2[] | undefined;
  private migratedFor: string | undefined;
  private readonly subs: Disposable[];

  constructor(private readonly o: CatalogOptions) {
    const changed = () => this.invalidate();
    this.subs = [o.registry.onDidChange(changed), o.installer.onDidChange(changed), o.icons.onDidChange(changed)];
  }

  /** Drop the cache (for example after `shipwreck.customAgents` changed) and notify. */
  invalidate(): void {
    this.cache = undefined;
    this.emitter.fire();
  }

  descriptors(): AgentDescriptorV2[] {
    return (this.cache ??= this.build());
  }

  /** Fetch icons for the agents a view is about to show (never the whole catalog at activation). */
  showIcons(ids: readonly string[]): void {
    const hash = this.o.registry.bodyHash();
    const agents = new Map(this.o.registry.agents().map((a) => [a.id, a]));
    const custom = new Map(this.o.customAgents().map((c) => [`custom:${c.name}`, c]));
    for (const id of ids) {
      const agent = agents.get(id);
      if (agent) this.o.icons.ensure(id, agent.icon, { registry: true, registryHash: hash });
      else this.o.icons.ensure(id, custom.get(id)?.icon);
    }
  }

  private icon(id: string): Pick<AgentDescriptor, "iconUri" | "iconMono"> {
    const stored = this.o.icons.get(id);
    return stored ? { iconUri: this.o.toIconUri(stored.path), iconMono: stored.mono } : {};
  }

  private build(): AgentDescriptorV2[] {
    const host = this.o.host ?? currentHost();
    const agents = this.o.registry.agents();
    const records = new Map(this.o.installer.records().map((r) => [r.id, r]));
    const aliases = aliasMap(agents);
    this.migrate(aliases);
    const out: AgentDescriptorV2[] = [];

    for (const c of this.o.customAgents()) {
      const id = `custom:${c.name}`;
      out.push({ id, name: c.name, description: c.command, icon: c.icon, ...this.icon(id), source: "custom", installed: true, installKind: "custom" });
    }

    for (const agent of agents) {
      const rec = records.get(agent.id);
      if (aliases.has(agent.id) && !rec) continue;
      out.push(this.registryDescriptor(agent, rec, host));
    }

    for (const rec of records.values()) {
      if (out.some((d) => d.id === rec.id)) continue;
      out.push({
        id: rec.id,
        name: rec.name,
        version: rec.version,
        installedVersion: rec.version,
        ...this.icon(rec.id),
        source: "registry",
        installed: true,
        installKind: rec.kind,
        installing: this.o.installer.installing(rec.id),
      });
    }
    return out;
  }

  private registryDescriptor(
    agent: RegistryAgent,
    rec: ReturnType<AgentInstaller["records"]>[number] | undefined,
    host: HostInfo,
  ): AgentDescriptorV2 {
    const pick = pickDistribution(agent, host);
    const kind = rec?.kind ?? (pick.kind === "none" ? undefined : pick.kind);
    return {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      version: agent.version,
      icon: agent.icon,
      ...this.icon(agent.id),
      source: "registry",
      installed: !!rec,
      installKind: kind,
      requires: kind === "npx" ? "node" : kind === "uvx" ? "uv" : null,
      installing: this.o.installer.installing(agent.id),
      ...(rec?.version && { installedVersion: rec.version }),
      ...(rec && isNewer(agent.version, rec.version) && { updateAvailable: true }),
      ...(!rec && pick.kind === "none" && { unavailableReason: pick.reason }),
      ...(agent.licenseUrl && { licenseUrl: agent.licenseUrl }),
      ...(rec
        ? rec.kind === "binary" && { verified: rec.verified === true }
        : pick.kind === "binary" && { verified: !!pick.target.sha256 }),
      ...((rec ? rec.emulated : pick.kind === "binary" && pick.emulated) && { emulated: true }),
    };
  }

  /** Move installed compatibility-id records to their canonical id, once per catalog body. */
  private migrate(aliases: Map<string, string>): void {
    const hash = this.o.registry.bodyHash();
    if (!aliases.size || hash === this.migratedFor) return;
    this.migratedFor = hash;
    void this.o.installer.migrateAliases(aliases).catch(() => undefined);
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}
