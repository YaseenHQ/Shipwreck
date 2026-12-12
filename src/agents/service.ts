/*
 * The agents package behind one object, for the host to wire.
 *
 * Construction does no I/O: no file read, no request, no timer. Work starts
 * only from user-visible moments:
 *   pickerOpened()   the agent picker or catalog opened: registry check when
 *                    older than 10 min, icons for the agents shown, and (with
 *                    `shipwreck.agents.autoUpdate`) staged background updates
 *   viewShown()      the chat view became visible: registry check when older than 12 h,
 *                    and (once) removal of the 0.1.x catalog cache and icons
 *   refreshRegistry() the refresh command or a registry URL change
 */
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Event, LaunchSpec } from "../protocol";
import type { CustomAgentConfig } from "../types";
import { AgentInstaller, type InstallPlan, type InstallProgress, type InstallRecord, type ResolvedLaunch } from "./agentInstaller";
import { AgentCatalog, type AgentDescriptorV2 } from "./descriptors";
import { IconStore } from "./iconStore";
import { ProfileCache } from "./profileCache";
import { RegistryStore, type RegistryStatus } from "./registryStore";
import { type MementoLike, which } from "./util";

export interface AgentServiceOptions {
  /** `context.globalStorageUri.fsPath`. */
  storageDir: string;
  /** `context.globalState`. */
  state: MementoLike;
  /** `shipwreck.registryUrl` (empty for the default). */
  registryUrl: () => string;
  /** `shipwreck.customAgents`. */
  customAgents: () => CustomAgentConfig[];
  /** `shipwreck.agents.autoUpdate` (default false). */
  autoUpdate: () => boolean;
  /** `webview.asWebviewUri(Uri.file(p)).toString()`. */
  toIconUri: (fsPath: string) => string;
  /**
   * A live agent process of this window runs from `dir` (the pool's live
   * LaunchSpecs). Replaced version folders are deleted only when this says
   * no; without it they wait until this window closes. Other windows are
   * checked through lock files.
   */
  inUse?: (dir: string) => boolean;
  fetch?: typeof fetch;
}

/**
 * 0.1.x kept the catalog in `registry-cache.json` and icons as `icons/<id>.svg`.
 * 0.2.0 names icons `<id>-<hash>.svg`, so an icon without the hash is an old one.
 */
async function dropLegacyCaches(storageDir: string): Promise<void> {
  const icons = path.join(storageDir, "icons");
  const old = await fsp.readdir(icons).catch(() => [] as string[]);
  await Promise.all([
    fsp.rm(path.join(storageDir, "registry-cache.json"), { force: true }),
    ...old.filter((f) => /\.svg$/i.test(f) && !/-[0-9a-f]{12}\.svg$/i.test(f)).map((f) => fsp.rm(path.join(icons, f), { force: true })),
  ]).catch(() => undefined);
}

export class AgentService {
  readonly registry: RegistryStore;
  readonly icons: IconStore;
  readonly installer: AgentInstaller;
  readonly catalog: AgentCatalog;
  readonly profiles: ProfileCache;
  readonly onDidChange: Event<void>;
  private readonly abort = new AbortController();
  private legacyCleanup: Promise<void> | undefined;

  constructor(private readonly o: AgentServiceOptions) {
    const signal = this.abort.signal;
    this.registry = new RegistryStore({ dir: path.join(o.storageDir, "registry"), url: o.registryUrl, fetch: o.fetch, signal });
    this.icons = new IconStore({ dir: path.join(o.storageDir, "icons"), fetch: o.fetch, signal });
    this.installer = new AgentInstaller({ agentsDir: path.join(o.storageDir, "agents"), state: o.state, registry: this.registry, signal, inUse: o.inUse });
    this.catalog = new AgentCatalog({
      registry: this.registry,
      installer: this.installer,
      icons: this.icons,
      customAgents: o.customAgents,
      toIconUri: o.toIconUri,
    });
    this.profiles = new ProfileCache(o.state);
    this.onDidChange = this.catalog.onDidChange;
  }

  descriptors(): AgentDescriptorV2[] {
    return this.catalog.descriptors();
  }

  registryStatus(): RegistryStatus {
    return this.registry.status();
  }

  /** The picker or catalog opened and shows `shownIds`. */
  async pickerOpened(shownIds: readonly string[]): Promise<void> {
    this.catalog.showIcons(shownIds);
    await this.registry.revalidate("picker");
    if (!this.o.autoUpdate()) return;
    for (const d of this.descriptors()) {
      if (d.updateAvailable && !d.installing) void this.installer.install(d.id).catch(() => undefined);
    }
  }

  viewShown(): Promise<void> {
    this.legacyCleanup ??= dropLegacyCaches(this.o.storageDir);
    return this.registry.revalidate("view");
  }

  refreshRegistry(): Promise<void> {
    return this.registry.revalidate("force");
  }

  /** The custom-agent setting changed. */
  customAgentsChanged(): void {
    this.catalog.invalidate();
  }

  plan(id: string): InstallPlan {
    return this.installer.plan(id);
  }

  install(id: string, o?: { signal?: AbortSignal; onProgress?: (p: InstallProgress) => void }): Promise<InstallRecord> {
    return this.installer.install(id, o);
  }

  uninstall(id: string): Promise<void> {
    return this.installer.uninstall(id);
  }

  /** How to start `agentId`; the command is always absolute. */
  async launch(agentId: string): Promise<ResolvedLaunch> {
    if (!agentId.startsWith("custom:")) return this.installer.launch(agentId);
    const name = agentId.slice("custom:".length);
    const c = this.o.customAgents().find((x) => x.name === name);
    if (!c) throw new Error(`Custom agent "${name}" is not configured.`);
    const command = path.isAbsolute(c.command) ? c.command : /[\\/]/.test(c.command) ? undefined : which(c.command, { ...process.env, ...c.env });
    if (!command) throw new Error(`${c.command}: command not found on PATH (custom agents need a command name on PATH or an absolute path).`);
    const spec: LaunchSpec = { command, args: c.args ?? [], ...(c.env && { env: c.env }), description: c.name, agentId };
    return { spec };
  }

  acceptLaunch(agentId: string, token: string): Promise<void> {
    return this.installer.acceptLaunch(agentId, token);
  }

  /** The agent initialized from its current version; old version folders can go. */
  started(agentId: string): Promise<void> {
    return agentId.startsWith("custom:") ? Promise.resolve() : this.installer.started(agentId);
  }

  /** Deactivate: abort downloads and installs, delete partial files. */
  async dispose(): Promise<void> {
    this.abort.abort(new Error("Shipwreck is shutting down."));
    await this.installer.dispose();
    await this.icons.whenIdle().catch(() => undefined);
    this.catalog.dispose();
    this.icons.dispose();
    this.registry.dispose();
  }
}
