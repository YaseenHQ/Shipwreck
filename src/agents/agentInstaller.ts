/*
 * Installs, updates, removes and launches registry agents.
 *
 * Layout under `<globalStorage>/agents`:
 *   <id>-<version>/          one folder per installed version
 *   <id>-<version>.staging/  being built; renamed into place on success
 *   .tmp/*.part              downloads in flight
 *   .locks/<pid>.json        version folders the window with that pid launched from
 *
 * - One install per agent id at a time; a second call joins the first.
 * - Every download and child process runs under the deactivate signal;
 *   `dispose()` aborts them and deletes this window's `.part`, `.staging`
 *   and half-built folders.
 * - An update builds the new version next to the old one and flips the
 *   record only on success, so a failed update leaves the old version
 *   launchable. The old folder is deleted after the new version has started
 *   once (`started`) and no process holds it: `inUse` answers for this
 *   window, and `.locks/<pid>.json` lists the version folders every other
 *   live window has launched from.
 * - Launch specs always carry an absolute command and never a batch file.
 *   A record from 0.1.x (`npx.cmd …`) launches the old way once while the
 *   preinstall runs in the background.
 *
 * Records live in globalState under the 0.1.x key; extra fields are ignored
 * by the 0.1.x reader, so old and new code can share them.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Event, LaunchSpec } from "../protocol";
import type { InstalledAgentRecord } from "../types";
import { download, type HttpGet } from "./download";
import { extract } from "./extract";
import { assertLaunchable, launchConfirmation, type LaunchConfirmation } from "./launchSafety";
import { npmInstall } from "./npmInstall";
import { currentHost, pickDistribution, type HostInfo, type DistPick } from "./platform";
import type { RegistryAgent } from "./registryDoc";
import { uvInstall } from "./uvInstall";
import {
  anySignal,
  Emitter,
  exists,
  type MementoLike,
  renameWithRetry,
  rmQuiet,
  samePath,
  strictlyWithin,
  which,
  within,
  writeFileAtomic,
} from "./util";

export const INSTALLED_KEY = "shipwreck.installedAgents";

export interface InstallRecord extends InstalledAgentRecord {
  /** sha256 of the download as received (binary installs). */
  sha256?: string;
  /** The registry published a digest and the download matched it. */
  verified?: boolean;
  platformKey?: string;
  /** An x86_64 build running under emulation. */
  emulated?: boolean;
  /** How `command`/`args` start the agent: `node` and `interpreter` put the entry in `args[0]`. */
  runner?: "node" | "exec" | "interpreter";
  /** Folders of replaced versions, deleted once this version has started. */
  retired?: string[];
  /** Token of the launch confirmation the user accepted (see launchSafety). */
  launchAccepted?: string;
  /** Compatibility ids this record moved from; threads may still name the agent by them. */
  aliases?: string[];
}

export interface InstallProgress {
  message?: string;
  received?: number;
  total?: number;
}

export interface InstallPlan {
  agentId: string;
  name: string;
  version: string;
  kind: "binary" | "npx" | "uvx";
  platformKey?: string;
  emulated: boolean;
  /** False when the registry lists no checksum for this download ("No checksum published"). */
  verified: boolean;
  licenseUrl?: string;
  license?: string;
  /** A runtime that must be on PATH. */
  requires?: "node" | "uv";
}

export interface ResolvedLaunch {
  spec: LaunchSpec;
  /** Ask the user before this launch (risky env); pass `token` to `acceptLaunch`. */
  confirm?: LaunchConfirmation;
  /** A 0.1.x record launched the old way while its preinstall runs. */
  legacy?: boolean;
}

export interface InstallerOptions {
  /** `<globalStorage>/agents`. */
  agentsDir: string;
  state: MementoLike;
  registry: { agent(id: string): RegistryAgent | undefined };
  host?: HostInfo;
  /** Aborted on deactivate. */
  signal?: AbortSignal;
  /** Test seams. */
  httpGet?: HttpGet;
  which?: (name: string) => string | undefined;
  /** Environment for npm and uv children. */
  env?: NodeJS.ProcessEnv;
  /**
   * A process of this window still runs from `dir`; its deletion waits.
   * Without it, any folder this window launched from counts as held until
   * the window closes.
   */
  inUse?: (dir: string) => boolean;
  now?: () => number;
  /** Test seams for telling windows apart. */
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

const STALE_MS = 24 * 3600_000;

export class AgentInstaller {
  private readonly emitter = new Emitter<void>();
  readonly onDidChange: Event<void> = this.emitter.event;
  private readonly inflight = new Map<string, Promise<InstallRecord>>();
  /** Paths this window is building; deleted on dispose. */
  private readonly temp = new Set<string>();
  private readonly abort = new AbortController();
  private swept = false;
  /** Version folders this window launched from, mirrored to `.locks/<pid>.json` for other windows. */
  private readonly held = new Set<string>();
  private lockWrite: Promise<void> = Promise.resolve();

  constructor(private readonly o: InstallerOptions) {}

  private get host(): HostInfo {
    return this.o.host ?? currentHost();
  }

  private which(name: string): string | undefined {
    return (this.o.which ?? which)(name);
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private get pid(): number {
    return this.o.pid ?? process.pid;
  }

  private get lockFile(): string {
    return path.join(this.o.agentsDir, ".locks", `${this.pid}.json`);
  }

  /* ---------- records ---------- */

  records(): InstallRecord[] {
    return this.o.state.get<InstallRecord[]>(INSTALLED_KEY, []);
  }

  /** The record for `id`, or for the canonical id a compatibility id `id` was migrated to. */
  record(id: string): InstallRecord | undefined {
    const recs = this.records();
    return recs.find((r) => r.id === id) ?? recs.find((r) => r.aliases?.includes(id));
  }

  private async put(rec: InstallRecord): Promise<void> {
    await this.o.state.update(INSTALLED_KEY, [...this.records().filter((r) => r.id !== rec.id), rec]);
    this.emitter.fire();
  }

  /** Move records of compatibility ids (alias → canonical) to the canonical id. */
  async migrateAliases(aliases: ReadonlyMap<string, string>): Promise<void> {
    const recs = this.records();
    let changed = false;
    const next = recs.map((r) => {
      const canonical = aliases.get(r.id);
      if (!canonical || recs.some((x) => x.id === canonical)) return r;
      changed = true;
      return { ...r, id: canonical, aliases: [...(r.aliases ?? []), r.id] };
    });
    if (!changed) return;
    await this.o.state.update(INSTALLED_KEY, next);
    this.emitter.fire();
  }

  installing(id: string): boolean {
    return this.inflight.has(id);
  }

  /* ---------- plan ---------- */

  /** What an install would do, for the confirmation (license, checksum, emulation). Throws when unavailable. */
  plan(id: string): InstallPlan {
    const agent = this.o.registry.agent(id);
    if (!agent) throw new Error(`Unknown agent: ${id}`);
    const pick = this.pick(agent);
    return {
      agentId: agent.id,
      name: agent.name,
      version: agent.version,
      kind: pick.kind,
      ...(pick.kind === "binary" && { platformKey: pick.key }),
      emulated: pick.kind === "binary" && pick.emulated,
      verified: pick.kind === "binary" ? !!pick.target.sha256 : true,
      ...(agent.licenseUrl && { licenseUrl: agent.licenseUrl }),
      ...(agent.license && { license: agent.license }),
      ...(pick.kind === "npx" && { requires: "node" as const }),
      ...(pick.kind === "uvx" && { requires: "uv" as const }),
    };
  }

  private pick(agent: RegistryAgent): Exclude<DistPick, { kind: "none" }> {
    const pick = pickDistribution(agent, this.host);
    if (pick.kind === "none") throw new Error(`${agent.name}: ${pick.reason}.`);
    return pick;
  }

  /* ---------- install ---------- */

  /**
   * Install (or update to) the registry's current version. Resolves with the
   * new record; the record changes only on success.
   */
  install(id: string, o: { signal?: AbortSignal; onProgress?: (p: InstallProgress) => void; force?: boolean } = {}): Promise<InstallRecord> {
    id = this.record(id)?.id ?? id;
    const running = this.inflight.get(id);
    if (running) return running;
    const job = this.doInstall(id, o).finally(() => {
      this.inflight.delete(id);
      this.emitter.fire();
    });
    this.inflight.set(id, job);
    this.emitter.fire();
    return job;
  }

  private async doInstall(id: string, o: { signal?: AbortSignal; onProgress?: (p: InstallProgress) => void; force?: boolean }): Promise<InstallRecord> {
    const agent = this.o.registry.agent(id);
    if (!agent) throw new Error(`Unknown agent: ${id}`);
    const pick = this.pick(agent);
    const prev = this.record(id);
    const name = `${agent.id}-${agent.version}`;
    const final = path.join(this.o.agentsDir, name);
    if (!strictlyWithin(this.o.agentsDir, final)) throw new Error(`${agent.name} has an invalid id or version in the registry.`);
    const current = prev?.installDir && samePath(prev.installDir, final) && prev.version === agent.version;
    if (current && !o.force && (await exists(final))) return prev;

    const signal = anySignal([this.abort.signal, this.o.signal, o.signal]);
    await this.sweepStale();
    const base = {
      id: agent.id,
      name: agent.name,
      version: agent.version,
      installDir: final,
      installedAt: this.now(),
    };
    let rec: InstallRecord;
    if (pick.kind === "binary") rec = { ...base, ...(await this.installBinary(name, pick, final, signal, o.onProgress)) };
    else if (pick.kind === "npx") rec = { ...base, ...(await this.installNpm(pick, final, signal, o.onProgress)) };
    else rec = { ...base, ...(await this.installUv(pick, final, !!current, signal, o.onProgress)) };

    const retired = [...(prev?.retired ?? []), ...(prev?.installDir && !current ? [prev.installDir] : [])].filter(
      (d) => strictlyWithin(this.o.agentsDir, d) && !samePath(d, final),
    );
    if (retired.length) rec.retired = retired;
    if (prev?.aliases) rec.aliases = prev.aliases;
    await this.put(rec);
    return rec;
  }

  private async installBinary(
    name: string,
    pick: Extract<DistPick, { kind: "binary" }>,
    final: string,
    signal: AbortSignal,
    onProgress?: (p: InstallProgress) => void,
  ): Promise<Omit<InstallRecord, "id" | "name" | "installedAt">> {
    const { target } = pick;
    onProgress?.({ message: "Downloading…" });
    const dl = await download({
      url: target.archive,
      dir: path.join(this.o.agentsDir, ".tmp"),
      name,
      sha256: target.sha256,
      signal,
      get: this.o.httpGet,
      onFile: (f) => this.temp.add(f),
      onProgress: (received, total) => onProgress?.({ message: "Downloading…", received, total }),
    });
    const staging = `${final}.staging`;
    this.temp.add(staging);
    try {
      await rmQuiet(staging);
      onProgress?.({ message: "Unpacking…" });
      await extract(dl.file, staging, { cmd: target.cmd, signal });
      const rel = await commandIn(staging, target.cmd);
      await replaceDir(staging, final);
      const command = path.join(final, rel);
      await assertRealpathWithin(final, command);
      if (process.platform !== "win32") await fsp.chmod(command, 0o755).catch(() => undefined);
      return {
        kind: "binary",
        command,
        args: target.args ?? [],
        ...(target.env && { env: target.env }),
        runner: "exec",
        sha256: dl.sha256,
        verified: dl.verified,
        platformKey: pick.key,
        ...(pick.emulated && { emulated: true }),
      };
    } finally {
      await rmQuiet(dl.file);
      await rmQuiet(staging);
      this.temp.delete(dl.file);
      this.temp.delete(staging);
    }
  }

  private async installNpm(
    pick: Extract<DistPick, { kind: "npx" }>,
    final: string,
    signal: AbortSignal,
    onProgress?: (p: InstallProgress) => void,
  ): Promise<Omit<InstallRecord, "id" | "name" | "installedAt">> {
    const node = this.which("node");
    if (!node) throw new Error("This agent is distributed with npm, but Node.js was not found on PATH.");
    const staging = `${final}.staging`;
    this.temp.add(staging);
    try {
      await rmQuiet(staging);
      onProgress?.({ message: `Installing ${pick.package}…` });
      const bin = await npmInstall({ spec: pick.package, dir: staging, node, signal, env: this.o.env });
      const rel = path.relative(staging, bin.entry);
      await replaceDir(staging, final);
      const entry = path.join(final, rel);
      const args = pick.args ?? [];
      const env = pick.env && { env: pick.env };
      if (bin.runner.kind === "node") return { kind: "npx", command: node, args: [entry, ...args], ...env, runner: "node" };
      if (bin.runner.kind === "exec") return { kind: "npx", command: entry, args, ...env, runner: "exec" };
      const interpreter = this.which(bin.runner.name);
      if (!interpreter) throw new Error(`This agent needs ${bin.runner.name}, which was not found on PATH.`);
      return { kind: "npx", command: interpreter, args: [entry, ...args], ...env, runner: "interpreter" };
    } finally {
      await rmQuiet(staging);
      this.temp.delete(staging);
    }
  }

  private async installUv(
    pick: Extract<DistPick, { kind: "uvx" }>,
    final: string,
    reinstall: boolean,
    signal: AbortSignal,
    onProgress?: (p: InstallProgress) => void,
  ): Promise<Omit<InstallRecord, "id" | "name" | "installedAt">> {
    const uv = this.which("uv");
    if (!uv) throw new Error("This agent is distributed with uv, but uv was not found on PATH.");
    // Venvs are not relocatable, so uv builds in the final folder; it is only recorded on success.
    if (!reinstall) await rmQuiet(final);
    this.temp.add(final);
    try {
      onProgress?.({ message: `Installing ${pick.package}…` });
      const launch = await uvInstall({ spec: pick.package, dir: final, uv, signal, env: this.o.env });
      this.temp.delete(final);
      return { kind: "uvx", command: launch.command, args: [...launch.args, ...(pick.args ?? [])], ...(pick.env && { env: pick.env }), runner: "exec" };
    } catch (e) {
      this.temp.delete(final);
      if (!reinstall) await rmQuiet(final);
      throw e;
    }
  }

  /** Delete `.part` and `.staging` leftovers of crashed windows (older than a day). */
  private async sweepStale(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    const old = (p: string) => fsp.stat(p).then((s) => this.now() - s.mtimeMs > STALE_MS, () => false);
    const tmp = path.join(this.o.agentsDir, ".tmp");
    for (const f of await fsp.readdir(tmp).catch(() => [])) {
      if (await old(path.join(tmp, f))) await rmQuiet(path.join(tmp, f));
    }
    for (const f of await fsp.readdir(this.o.agentsDir).catch(() => [])) {
      const p = path.join(this.o.agentsDir, f);
      if (f.endsWith(".staging") && (await old(p))) await rmQuiet(p);
    }
  }

  /* ---------- uninstall ---------- */

  async uninstall(id: string): Promise<void> {
    const rec = this.record(id);
    if (!rec) return;
    await this.o.state.update(INSTALLED_KEY, this.records().filter((r) => r.id !== rec.id));
    for (const dir of [rec.installDir, ...(rec.retired ?? [])]) {
      if (dir && strictlyWithin(this.o.agentsDir, dir)) await rmQuiet(dir);
    }
    this.emitter.fire();
  }

  /* ---------- launch ---------- */

  async launch(id: string): Promise<ResolvedLaunch> {
    const rec = this.record(id);
    if (!rec) throw new Error(`Agent "${id}" is not installed.`);
    const spec = (command: string, args = rec.args): LaunchSpec => ({
      command,
      args,
      ...(rec.env && { env: rec.env }),
      description: rec.name,
      agentId: rec.id,
      ...(rec.version && { version: rec.version }),
    });

    if ((rec.kind === "npx" || rec.kind === "uvx") && !path.isAbsolute(rec.command)) {
      // A 0.1.x record: launch it the old way this once, and preinstall in the background.
      const command = this.which(rec.command);
      if (!command) throw new Error(`${rec.command} was not found on PATH.`);
      if (this.o.registry.agent(rec.id) && !this.installing(rec.id)) void this.install(rec.id).catch(() => undefined);
      return { spec: spec(command), legacy: true };
    }

    const dir = rec.installDir;
    if (!dir || !strictlyWithin(this.o.agentsDir, dir)) throw new Error(`${rec.name}'s install folder is missing. Reinstall it.`);
    let command = rec.command;
    if (rec.runner === "node" || rec.runner === "interpreter") {
      if (!rec.args[0] || !strictlyWithin(dir, rec.args[0])) throw new Error(`${rec.name}'s entry is outside its install folder. Reinstall it.`);
      // Version managers re-point node; find it again when the recorded one is gone.
      if (rec.runner === "node" && !fs.existsSync(command)) {
        command = this.which("node") ?? "";
        if (!command) throw new Error(`${rec.name} needs Node.js, which was not found on PATH.`);
      }
    } else if (!strictlyWithin(dir, command)) {
      throw new Error(`${rec.name}'s launch command is outside its install folder. Reinstall it.`);
    }
    assertLaunchable(command, rec.name);
    await this.hold(dir);
    const confirm = launchConfirmation(rec.args, rec.env, rec.launchAccepted);
    return { spec: spec(command), ...(confirm && { confirm }) };
  }

  /** Remember that the user accepted the launch confirmation `token` for `id`. */
  async acceptLaunch(id: string, token: string): Promise<void> {
    const rec = this.record(id);
    if (rec) await this.put({ ...rec, launchAccepted: token });
  }

  /** The agent started from its current version: delete replaced version folders no process holds. */
  async started(id: string): Promise<void> {
    const rec = this.record(id);
    if (!rec?.retired?.length) return;
    const elsewhere = await this.heldByOtherWindows();
    const left: string[] = [];
    for (const dir of rec.retired) {
      if (!strictlyWithin(this.o.agentsDir, dir) || (rec.installDir && samePath(dir, rec.installDir))) continue;
      if (this.heldHere(dir) || elsewhere.some((d) => samePath(d, dir))) {
        left.push(dir);
        continue;
      }
      await this.release(dir);
      // Windows refuses to delete a running executable; such a folder waits for the next start.
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => left.push(dir));
    }
    const { retired: _r, ...rest } = rec;
    await this.put(left.length ? { ...rest, retired: left } : rest);
  }

  /* ---------- version folders held by live processes ---------- */

  private heldHere(dir: string): boolean {
    if (this.o.inUse) return this.o.inUse(dir);
    return [...this.held].some((d) => samePath(d, dir));
  }

  private hold(dir: string): Promise<void> {
    if ([...this.held].some((d) => samePath(d, dir))) return this.lockWrite;
    this.held.add(dir);
    return this.writeLock();
  }

  private release(dir: string): Promise<void> {
    const had = [...this.held].filter((d) => samePath(d, dir));
    if (!had.length) return this.lockWrite;
    for (const d of had) this.held.delete(d);
    return this.writeLock();
  }

  /** Rewrite this window's lock file; failures only make other windows delete less eagerly. */
  private writeLock(): Promise<void> {
    const dirs = [...this.held];
    this.lockWrite = this.lockWrite
      .then(() => (dirs.length ? writeFileAtomic(this.lockFile, JSON.stringify(dirs)) : fsp.rm(this.lockFile, { force: true })))
      .catch(() => undefined);
    return this.lockWrite;
  }

  /** Version folders listed by other live windows; lock files of dead windows are deleted. */
  private async heldByOtherWindows(): Promise<string[]> {
    const locks = path.join(this.o.agentsDir, ".locks");
    const isAlive = this.o.isAlive ?? pidAlive;
    const out: string[] = [];
    for (const f of await fsp.readdir(locks).catch(() => [] as string[])) {
      const m = /^(\d+)\.json$/.exec(f);
      if (!m || Number(m[1]) === this.pid) continue;
      const file = path.join(locks, f);
      if (!isAlive(Number(m[1]))) {
        await rmQuiet(file);
        continue;
      }
      try {
        const dirs: unknown = JSON.parse(await fsp.readFile(file, "utf8"));
        if (Array.isArray(dirs)) out.push(...dirs.filter((d): d is string => typeof d === "string"));
      } catch {
        // Unreadable or mid-write: nothing to add; a later start looks again.
      }
    }
    return out;
  }

  /** Abort installs and delete this window's partial files and lock (deactivate). */
  async dispose(): Promise<void> {
    this.abort.abort(new Error("Shipwreck is shutting down."));
    await Promise.allSettled(this.inflight.values());
    await Promise.all([...this.temp].map(rmQuiet));
    this.temp.clear();
    this.held.clear();
    await this.writeLock();
    this.emitter.dispose();
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The command's path relative to `dir`: exact, inside a single top-level folder, or with `.exe` on Windows. */
async function commandIn(dir: string, cmd: string): Promise<string> {
  const rel = cmd.replace(/\\/g, "/");
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new Error(`The registry command ${cmd} is not relative.`);
  const roots = [dir];
  const kids = (await fsp.readdir(dir, { withFileTypes: true })).filter((k) => k.isDirectory());
  if (kids.length === 1) roots.push(path.join(dir, kids[0].name));
  for (const root of roots) {
    for (const candidate of [rel, ...(process.platform === "win32" && !/\.exe$/i.test(rel) ? [`${rel}.exe`] : [])]) {
      const file = path.resolve(root, candidate);
      if (!strictlyWithin(dir, file)) throw new Error(`The registry command ${cmd} points outside the install folder.`);
      if (await exists(file)) return path.relative(dir, file);
    }
  }
  throw new Error(`The download does not contain ${cmd}.`);
}

async function assertRealpathWithin(dir: string, file: string): Promise<void> {
  const [d, f] = await Promise.all([fsp.realpath(dir), fsp.realpath(file)]);
  if (!within(d, f)) throw new Error("The agent's command links outside its install folder.");
}

/** Move a finished staging folder into place, replacing an older copy of the same version. */
async function replaceDir(staging: string, final: string): Promise<void> {
  await rmQuiet(final);
  await renameWithRetry(staging, final);
}
