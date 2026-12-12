/*
 * Agent launch bench (run by scripts/bench.js): spawn → `initialize` reply
 * for the fixture npm agent, launched the 0.1.2 way (`npx -y <pkg>` through
 * a shell, so cmd.exe on Windows, as 0.1.2 did) and the 0.2.0 way
 * (preinstalled, `node <entry>`), plus the process tree each one runs.
 * Everything is offline: the package is a local tarball.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AgentInstaller } from "../../src/agents/agentInstaller";
import { which, type MementoLike } from "../../src/agents/util";
import type { LaunchSpec } from "../../src/protocol";
import { spawnAndInitialize, writeFixtureTarball } from "./npmFixture";

const round = (n: number) => Math.round(n * 10) / 10;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

class Memento implements MementoLike {
  data = new Map<string, unknown>();
  get<T>(key: string, d: T): T {
    return (this.data.has(key) ? this.data.get(key) : d) as T;
  }
  update(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
    return Promise.resolve();
  }
}

/** Names of `pid` and its descendants (console hosts excluded). */
function processTree(pid: number): string[] {
  let rows: { pid: number; ppid: number; name: string }[];
  if (process.platform === "win32") {
    const ps = which("powershell.exe") ?? "powershell.exe";
    const json = execFileSync(ps, ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress"], {
      encoding: "utf8",
      windowsHide: true,
    });
    rows = (JSON.parse(json) as { ProcessId: number; ParentProcessId: number; Name: string }[]).map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name }));
  } else {
    rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), name: basename(m[3].trim()) }));
  }
  const tree = new Set([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) {
      if (tree.has(r.ppid) && !tree.has(r.pid)) {
        tree.add(r.pid);
        grew = true;
      }
    }
  }
  return rows.filter((r) => tree.has(r.pid) && !/^conhost/i.test(r.name)).map((r) => r.name);
}

async function measure(spec: LaunchSpec, cwd: string, runs: number, spawn?: (s: LaunchSpec, cwd: string) => ChildProcessWithoutNullStreams) {
  const ms: number[] = [];
  let tree: string[] = [];
  for (let i = 0; i < runs; i++) {
    const r = await spawnAndInitialize(spec, cwd, {
      spawn,
      timeoutMs: 60_000,
      whileRunning: i === 0 ? async (pid) => void (tree = processTree(pid)) : undefined,
    });
    // The first run also lists the process tree, which steals CPU; keep it out of the timing.
    if (i > 0 || runs === 1) ms.push(r.ms);
  }
  return { medianMs: round(median(ms)), minMs: round(Math.min(...ms)), runs: ms.length, processes: tree.length, tree };
}

export async function benchAgentLaunch(o: { root: string; runs?: number; legacyRuns?: number }) {
  const tmp = mkdtempSync(join(tmpdir(), "sw-bench-agents-"));
  try {
    const tgz = writeFixtureTarball(tmp, join(o.root, "test", "agents", "fixtures", "npm-agent"));
    const env = { ...process.env, npm_config_offline: "true", npm_config_cache: join(tmp, "npm-cache"), npm_config_update_notifier: "false" };
    const workspace = join(tmp, "workspace");
    mkdirSync(workspace);
    const installer = new AgentInstaller({
      agentsDir: join(tmp, "agents"),
      state: new Memento(),
      registry: { agent: () => ({ id: "fixture", name: "Fixture", version: "1.0.0", distribution: { npx: { package: tgz } } }) },
      env,
    });
    const t0 = performance.now();
    await installer.install("fixture");
    const installMs = round(performance.now() - t0);
    const { spec } = await installer.launch("fixture");
    const preinstalled = await measure(spec, workspace, (o.runs ?? 9) + 1);

    // 0.1.2: the record is `npx -y <pkg>` (here `--package=<tgz> <bin>`, as npx needs for a tarball), spawned through a shell as 0.1.2 did.
    const legacySpec: LaunchSpec = { command: process.platform === "win32" ? "npx.cmd" : "npx", args: ["-y", `--package=${tgz}`, "shipwreck-fixture-agent"], env };
    const legacySpawn = (s: LaunchSpec, cwd: string) =>
      spawn(s.command, s.args, { cwd, env: { ...process.env, ...s.env }, shell: process.platform === "win32", windowsHide: true }) as ChildProcessWithoutNullStreams;
    await spawnAndInitialize(legacySpec, workspace, { spawn: legacySpawn, timeoutMs: 120_000 }); // cold npx cache, not counted
    const legacy = await measure(legacySpec, workspace, (o.legacyRuns ?? 3) + 1, legacySpawn);

    return {
      fixture: "local tarball, no dependencies, offline",
      target: { spawnToInitializeMs: 400, agentProcesses: 1 },
      preinstalledNpm: { installOnceMs: installMs, spawned: basename(spec.command).toLowerCase(), ...preinstalled },
      legacyNpx012: legacy,
      speedup: round(legacy.medianMs / preinstalled.medianMs),
      meetsTarget: preinstalled.medianMs <= 400 && preinstalled.processes === 1,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}
