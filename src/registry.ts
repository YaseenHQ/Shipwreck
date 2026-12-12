/*
 * 0.1.x registry API, kept for the 0.1.x controller until Phase C wires
 * `AgentService`. It now sits on `RegistryStore`: activation makes at most
 * one conditional request per 12 h (shared across windows) instead of a full
 * fetch every time, and the platform pick knows musl and arm64 emulation.
 */
import * as path from "path";
import * as vscode from "vscode";
import { currentHost, hostLabel, pickDistribution } from "./agents/platform";
import type { RegistryAgent as Agent, RegistryBinaryTarget, RegistryDistribution as Distribution } from "./agents/registryDoc";
import { DEFAULT_REGISTRY_URL as DEFAULT_URL, RegistryStore } from "./agents/registryStore";

export const DEFAULT_REGISTRY_URL = DEFAULT_URL;

export type RegistryBinaryDist = RegistryBinaryTarget;
export type RegistryDistribution = Distribution;
export type RegistryAgent = Agent;

/** Current platform key as used by the registry's binary distribution map. */
export function platformKey(): string {
  return hostLabel(currentHost());
}

export class RegistryService {
  private readonly store: RegistryStore;
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(context: vscode.ExtensionContext) {
    this.store = new RegistryStore({
      dir: path.join(context.globalStorageUri.fsPath, "registry"),
      url: () => vscode.workspace.getConfiguration("shipwreck").get<string>("registryUrl") || DEFAULT_REGISTRY_URL,
    });
    this.store.onDidChange(() => this.onDidChangeEmitter.fire());
  }

  /** Load the disk cache, then revalidate in the background when it is older than 12 h. */
  init(): Promise<void> {
    if (this.store.agents().length) this.onDidChangeEmitter.fire();
    void this.store.revalidate("view");
    return Promise.resolve();
  }

  /** Revalidate now; throws only when there is no catalog at all. */
  async refresh(): Promise<void> {
    await this.store.revalidate("force");
    const status = this.store.status();
    if (status.error && !status.hasCatalog) throw new Error(status.error);
  }

  agents(): RegistryAgent[] {
    return this.store.agents();
  }

  agent(id: string): RegistryAgent | undefined {
    return this.store.agent(id);
  }

  /** Pick the best distribution descriptor for this platform. */
  distFor(agent: RegistryAgent):
    | { kind: "npx"; package: string; args?: string[]; env?: Record<string, string> }
    | { kind: "uvx"; package: string; args?: string[]; env?: Record<string, string> }
    | { kind: "binary"; dist: RegistryBinaryDist }
    | undefined {
    const pick = pickDistribution(agent, currentHost());
    if (pick.kind === "none") return undefined;
    if (pick.kind === "binary") return { kind: "binary", dist: pick.target };
    return pick;
  }

  requires(agent: RegistryAgent): "node" | "uv" | null {
    const d = this.distFor(agent);
    if (!d) return null;
    if (d.kind === "npx") return "node";
    if (d.kind === "uvx") return "uv";
    return null;
  }
}
