import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs/promises";
import * as crypto from "crypto";
import * as https from "https";
import { spawnSync } from "child_process";
import { findOnPath } from "./acp/process";
import { RegistryAgent, RegistryService, platformKey } from "./registry";
import { IconService } from "./icons";
import { isDirectChild, isInside } from "./paths";
import { AgentDescriptor, CustomAgentConfig, InstalledAgentRecord } from "./types";

const INSTALLED_KEY = "shipwreck.installedAgents";

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  description?: string;
}

export function commandExists(cmd: string): boolean {
  return !!findOnPath(cmd);
}

const SAFE_SEGMENT = /^[\w.-]+$/;

function safeSegment(value: string, what: string): string {
  if (!SAFE_SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid agent ${what} in the registry: ${JSON.stringify(value)}`);
  }
  return value;
}

/** npm package runner executable for the current platform. */
export function npxCommand(): string {
  return process.platform === "win32" ? "npx.cmd" : "npx";
}

export function uvxCommand(): string {
  return process.platform === "win32" ? "uvx.exe" : "uvx";
}

export class Installer {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly registry: RegistryService,
    private readonly icons?: IconService,
  ) {}

  /* ---------- installed records ---------- */

  installed(): InstalledAgentRecord[] {
    return this.context.globalState.get<InstalledAgentRecord[]>(INSTALLED_KEY, []);
  }

  record(id: string): InstalledAgentRecord | undefined {
    return this.installed().find((r) => r.id === id);
  }

  private async save(records: InstalledAgentRecord[]): Promise<void> {
    await this.context.globalState.update(INSTALLED_KEY, records);
    this.onDidChangeEmitter.fire();
  }

  /* ---------- descriptors ---------- */

  customAgents(): CustomAgentConfig[] {
    return vscode.workspace
      .getConfiguration("shipwreck")
      .get<CustomAgentConfig[]>("customAgents", []);
  }

  descriptors(): AgentDescriptor[] {
    const installed = this.installed();
    const out: AgentDescriptor[] = [];

    for (const custom of this.customAgents()) {
      const id = `custom:${custom.name}`;
      this.icons?.ensure(id, custom.icon);
      out.push({
        id,
        name: custom.name,
        description: custom.command,
        icon: custom.icon,
        ...this.icons?.get(id),
        source: "custom",
        installed: true,
        installKind: "custom",
      });
    }

    for (const agent of this.registry.agents()) {
      const rec = installed.find((r) => r.id === agent.id);
      this.icons?.ensure(agent.id, agent.icon);
      out.push({
        id: agent.id,
        name: agent.name,
        description: agent.description,
        version: agent.version,
        icon: agent.icon,
        ...this.icons?.get(agent.id),
        source: "registry",
        installed: !!rec,
        installKind: this.registry.distFor(agent)?.kind,
        requires: this.registry.requires(agent),
      });
    }

    // Registry-installed agents that disappeared from the registry.
    for (const rec of installed) {
      if (!out.some((a) => a.id === rec.id)) {
        out.push({
          id: rec.id,
          name: rec.name,
          version: rec.version,
          source: "registry",
          installed: true,
          installKind: rec.kind,
        });
      }
    }
    return out;
  }

  /* ---------- install / uninstall ---------- */

  async install(
    agentOrId: RegistryAgent | string,
    progress?: vscode.Progress<{ message?: string }>,
  ): Promise<InstalledAgentRecord> {
    const agent =
      typeof agentOrId === "string" ? this.registry.agent(agentOrId) : agentOrId;
    if (!agent) throw new Error(`Unknown agent: ${String(agentOrId)}`);

    const dist = this.registry.distFor(agent);
    if (!dist) {
      throw new Error(
        `${agent.name} has no distribution for ${platformKey()} in the registry.`,
      );
    }

    let record: InstalledAgentRecord;
    if (dist.kind === "binary") {
      const dir = path.join(
        this.agentsDir(),
        `${safeSegment(agent.id, "id")}-${safeSegment(agent.version ?? "latest", "version")}`,
      );
      if (!isDirectChild(this.agentsDir(), dir) || !isInside(dir, path.resolve(dir, dist.dist.cmd))) {
        throw new Error(`${agent.name} has an invalid install folder or command in the registry.`);
      }
      progress?.report({ message: `Downloading ${agent.name}…` });
      await this.downloadAndExtract(agent, dist.dist, dir, progress);
      record = {
        id: agent.id,
        name: agent.name,
        version: agent.version,
        kind: "binary",
        installDir: dir,
        command: "",
        args: [],
        installedAt: Date.now(),
      };
      const spec = await this.binaryLaunch(record, dist.dist);
      record.command = spec.command;
      record.args = spec.args;
      record.env = spec.env;
    } else if (dist.kind === "npx") {
      if (!commandExists("npx") && !commandExists("node")) {
        throw new Error(`${agent.name} is distributed via npm but Node.js/npm was not found on PATH.`);
      }
      record = {
        id: agent.id,
        name: agent.name,
        version: agent.version,
        kind: "npx",
        command: npxCommand(),
        args: ["-y", dist.package, ...(dist.args ?? [])],
        env: dist.env,
        installedAt: Date.now(),
      };
    } else {
      if (!commandExists("uvx") && !commandExists("uv")) {
        throw new Error(`${agent.name} is distributed via uv but uv/uvx was not found on PATH.`);
      }
      record = {
        id: agent.id,
        name: agent.name,
        version: agent.version,
        kind: "uvx",
        command: uvxCommand(),
        args: [dist.package, ...(dist.args ?? [])],
        env: dist.env,
        installedAt: Date.now(),
      };
    }

    await this.save([...this.installed().filter((r) => r.id !== agent.id), record]);
    return record;
  }

  async uninstall(id: string): Promise<void> {
    if (id.startsWith("custom:")) {
      const config = vscode.workspace.getConfiguration("shipwreck");
      const name = id.slice("custom:".length);
      // The setting is machine-scoped, so only the user value can hold the agent.
      const agents = config.inspect<CustomAgentConfig[]>("customAgents")?.globalValue;
      if (agents?.some((a) => a.name === name)) {
        await config.update("customAgents", agents.filter((a) => a.name !== name), vscode.ConfigurationTarget.Global);
      }
      this.onDidChangeEmitter.fire();
      return;
    }
    const rec = this.record(id);
    if (rec?.installDir && isDirectChild(this.agentsDir(), rec.installDir)) {
      await fs.rm(rec.installDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await this.save(this.installed().filter((r) => r.id !== id));
  }

  /* ---------- launch resolution ---------- */

  /** Resolve a launch spec for an installed agent or `custom:` descriptor. */
  async launchSpec(agentId: string): Promise<LaunchSpec> {
    if (agentId.startsWith("custom:")) {
      const name = agentId.slice("custom:".length);
      const custom = this.customAgents().find((c) => c.name === name);
      if (!custom) throw new Error(`Custom agent "${name}" is not configured.`);
      return {
        command: custom.command,
        args: custom.args ?? [],
        env: custom.env,
        description: custom.name,
      };
    }

    const rec = this.record(agentId);
    if (!rec) throw new Error(`Agent "${agentId}" is not installed.`);

    if (rec.kind === "binary") {
      if (!rec.command) {
        const agent = this.registry.agent(agentId);
        const dist = agent ? this.registry.distFor(agent) : undefined;
        if (dist?.kind !== "binary") throw new Error(`${rec.name} has no launch command recorded. Reinstall it.`);
        return this.binaryLaunch(rec, dist.dist);
      }
      this.assertCommandInsideInstallDir(rec, rec.command);
    }
    return { command: rec.command, args: rec.args, env: rec.env, description: rec.name };
  }

  private agentsDir(): string {
    return path.join(this.context.globalStorageUri.fsPath, "agents");
  }

  private assertCommandInsideInstallDir(rec: InstalledAgentRecord, cmdPath: string): void {
    if (
      !rec.installDir ||
      !isDirectChild(this.agentsDir(), rec.installDir) ||
      !isInside(rec.installDir, path.resolve(rec.installDir, cmdPath))
    ) {
      throw new Error(`${rec.name}'s launch command is outside its install folder. Reinstall it.`);
    }
  }

  private async binaryLaunch(
    rec: InstalledAgentRecord,
    dist: { cmd: string; args?: string[]; env?: Record<string, string> },
  ): Promise<LaunchSpec> {
    this.assertCommandInsideInstallDir(rec, dist.cmd);
    let cmdPath = path.resolve(rec.installDir!, dist.cmd);
    // Some archives wrap everything in a single top-level directory.
    if (!(await exists(cmdPath))) {
      const children = await fs.readdir(rec.installDir!, { withFileTypes: true });
      const dirs = children.filter((c) => c.isDirectory());
      if (dirs.length === 1) {
        const nested = path.resolve(rec.installDir!, dirs[0].name, dist.cmd);
        if (await exists(nested)) cmdPath = nested;
      }
    }
    this.assertCommandInsideInstallDir(rec, cmdPath);
    return {
      command: cmdPath,
      args: dist.args ?? [],
      env: dist.env,
      description: rec.name,
    };
  }

  /* ---------- binary download + extract ---------- */

  private async downloadAndExtract(
    agent: RegistryAgent,
    dist: { archive: string; sha256?: string },
    destDir: string,
    progress?: vscode.Progress<{ message?: string }>,
  ): Promise<void> {
    const archivePath = path.join(destDir, path.basename(new URL(dist.archive).pathname));
    await fs.mkdir(destDir, { recursive: true });

    await download(dist.archive, archivePath);

    if (dist.sha256) {
      progress?.report({ message: "Verifying checksum…" });
      const hash = crypto.createHash("sha256");
      hash.update(await fs.readFile(archivePath));
      const digest = hash.digest("hex");
      if (digest.toLowerCase() !== dist.sha256.toLowerCase()) {
        await fs.rm(archivePath, { force: true });
        throw new Error(
          `Checksum mismatch for ${agent.name}: expected ${dist.sha256}, got ${digest}.`,
        );
      }
    }

    progress?.report({ message: "Extracting…" });
    await extractArchive(archivePath, destDir);
    await fs.rm(archivePath, { force: true }).catch(() => undefined);
  }
}

function download(url: string, dest: string, redirects = 5): Promise<void> {
  return new Promise((resolve, reject) => {
    if (new URL(url).protocol !== "https:") return reject(new Error(`Refusing to download over a non-HTTPS URL: ${url}`));
    const req = https.get(url, { headers: { "user-agent": "vscode-acp-client" } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error("Too many redirects"));
        const next = new URL(res.headers.location, url).toString();
        return resolve(download(next, dest, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }
      const file = require("fs").createWriteStream(dest) as import("fs").WriteStream;
      res.pipe(file);
      file.on("finish", () => file.close(() => resolve()));
      file.on("error", reject);
    });
    req.on("error", reject);
  });
}

/**
 * Extract a .zip / .tar.gz / .tgz archive. Uses the system tar (bsdtar on
 * Windows 10+, which also extracts zip) and falls back to PowerShell for zip.
 */
async function extractArchive(archive: string, destDir: string): Promise<void> {
  const isZip = archive.toLowerCase().endsWith(".zip");
  const tar = findOnPath("tar");
  const args = isZip
    ? ["-xf", archive, "-C", destDir]
    : ["-xzf", archive, "-C", destDir];
  const r = tar ? spawnSync(tar, args, { stdio: "pipe" }) : undefined;
  if (r?.status === 0) return;

  const powershell = isZip && process.platform === "win32" ? findOnPath("powershell") : undefined;
  if (powershell) {
    const ps = spawnSync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Expand-Archive -LiteralPath ${JSON.stringify(archive)} -DestinationPath ${JSON.stringify(destDir)} -Force`,
      ],
      { stdio: "pipe" },
    );
    if (ps.status === 0) return;
  }
  throw new Error(
    `Failed to extract ${archive}: ${r ? r.stderr?.toString() || r.error?.message || "unknown error" : "tar was not found on PATH"}`,
  );
}
