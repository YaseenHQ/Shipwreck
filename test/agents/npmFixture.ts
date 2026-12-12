/* The fixture npm agent as a tarball, and a one-shot "spawn → initialize" timer (tests and bench). */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LaunchSpec } from "../../src/protocol";
import { tarGz } from "./archives";

/** Writes `shipwreck-fixture-agent-1.0.0.tgz` into `dir` and returns its path. */
export function writeFixtureTarball(dir: string, fixtureDir = join(__dirname, "fixtures", "npm-agent")): string {
  const file = join(dir, "shipwreck-fixture-agent-1.0.0.tgz");
  writeFileSync(
    file,
    tarGz(["package.json", "agent.js"].map((f) => ({ name: `package/${f}`, data: readFileSync(join(fixtureDir, f)), mode: 0o755 }))),
  );
  return file;
}

export interface InitResult {
  ms: number;
  result: { _meta: { entry: string; argv: string[]; flag: string | null } };
}

/** Spawn the spec directly (no shell), time `initialize` until its reply, then close stdin and wait for exit. */
export function spawnAndInitialize(
  spec: LaunchSpec,
  cwd: string,
  o: { timeoutMs?: number; spawn?: (spec: LaunchSpec, cwd: string) => ChildProcessWithoutNullStreams; whileRunning?: (pid: number) => Promise<void> } = {},
): Promise<InitResult> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child =
      o.spawn?.(spec, cwd) ??
      spawn(spec.command, spec.args, { cwd, env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    let replied = false;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`initialize timed out; stderr: ${err.slice(-2000)}`));
    }, o.timeoutMs ?? 20_000);
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    child.on("error", reject);
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      const reply = out
        .split("\n")
        .filter((l) => l.trim().startsWith("{") && l.trim().endsWith("}"))
        .map((l) => JSON.parse(l) as { id?: number; result: InitResult["result"] })
        .find((m) => m.id === 1);
      if (!reply || replied) return;
      replied = true;
      const ms = performance.now() - t0;
      clearTimeout(timer);
      const result = reply.result;
      // Resolve once the agent has exited on EOF, so callers can delete its folder.
      child.on("close", () => resolve({ ms, result }));
      void (o.whileRunning?.(child.pid ?? 0) ?? Promise.resolve()).catch(() => undefined).finally(() => child.stdin.end());
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } }) + "\n");
  });
}
