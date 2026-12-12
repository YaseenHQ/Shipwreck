/*
 * npm agents are installed once and then launched as `node <entry>`.
 *
 * Install: `node <npm-cli.js> install --prefix <dir> <pkg>@<ver> --no-audit
 * --no-fund` with cwd = <dir>, so no workspace `.npmrc` or `node_modules`
 * takes part, and no cmd.exe is involved. Launch: one process, no npm, no
 * network. A workspace that ships its own copy of the agent cannot change
 * what runs.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { sniffFormat } from "./extract";
import { run, which, within } from "./util";

/** npm's CLI script next to a Node install (Windows and POSIX layouts), or via `npm` on PATH. */
export function findNpmCli(node: string): string | undefined {
  const rel = path.join("node_modules", "npm", "bin", "npm-cli.js");
  const nodeDir = path.dirname(node);
  const candidates = [path.join(nodeDir, rel), path.join(nodeDir, "..", "lib", rel)];
  const npm = which("npm");
  if (npm) {
    candidates.push(path.join(path.dirname(npm), rel));
    try {
      candidates.push(fs.realpathSync(npm)); // POSIX: bin/npm -> ../lib/node_modules/npm/bin/npm-cli.js
    } catch {
      /* dangling link */
    }
  }
  return candidates.find((c) => c.endsWith("npm-cli.js") && fs.existsSync(c));
}

/** The package name of an npm spec: `@scope/pkg@1.2.3` → `@scope/pkg`. */
export function npmPackageName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
}

export type BinRunner = { kind: "node" } | { kind: "exec" } | { kind: "interpreter"; name: string };

export interface NpmBin {
  /** Absolute path of the bin file. */
  entry: string;
  runner: BinRunner;
}

export interface NpmInstallOptions {
  /** `pkg@X.Y.Z`, or a tarball path. */
  spec: string;
  /** Install prefix; created, and used as the cwd. */
  dir: string;
  node: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export async function npmInstall(o: NpmInstallOptions): Promise<NpmBin> {
  const cli = findNpmCli(o.node);
  if (!cli) throw new Error("npm was not found next to Node.js; it is needed to install this agent.");
  await fsp.mkdir(o.dir, { recursive: true });
  await run(o.node, [cli, "install", "--prefix", o.dir, o.spec, "--no-audit", "--no-fund", "--loglevel=error"], {
    cwd: o.dir,
    env: o.env,
    signal: o.signal,
  });
  return resolveNpmBin(o.dir, installedName(o.dir) ?? npmPackageName(o.spec));
}

/** The single dependency npm recorded in the prefix's package.json (works for tarball specs too). */
function installedName(dir: string): string | undefined {
  try {
    const deps = Object.keys((JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { dependencies?: object }).dependencies ?? {});
    return deps.length === 1 ? deps[0] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bin npm exec would run: a string `bin`, the only entry, or the entry
 * named after the unscoped package name.
 */
export async function resolveNpmBin(dir: string, name: string): Promise<NpmBin> {
  const pkgDir = path.join(dir, "node_modules", ...name.split("/"));
  const manifest = JSON.parse(await fsp.readFile(path.join(pkgDir, "package.json"), "utf8")) as { bin?: string | Record<string, string> };
  const bin = manifest.bin;
  const entries = typeof bin === "string" ? [bin] : bin && typeof bin === "object" ? Object.values(bin) : [];
  const unscoped = name.replace(/^@[^/]+\//, "");
  const rel = typeof bin === "string" || entries.length === 1 ? entries[0] : bin && typeof bin === "object" ? bin[unscoped] : undefined;
  if (typeof rel !== "string" || !rel) throw new Error(`${name} does not declare a command to run.`);
  const entry = path.resolve(pkgDir, rel);
  if (!within(pkgDir, entry)) throw new Error(`${name}'s command points outside its package.`);
  return { entry, runner: await runnerFor(entry) };
}

/**
 * How to start a bin file without its `.bin` shim (never a batch file): JS
 * runs under node, a native executable runs directly, a script with another
 * interpreter runs directly on POSIX and through that interpreter on Windows.
 */
async function runnerFor(entry: string): Promise<BinRunner> {
  if (/\.(c|m)?js$/i.test(entry)) return { kind: "node" };
  const fh = await fsp.open(entry, "r");
  let head: Buffer;
  try {
    head = Buffer.alloc(256);
    head = head.subarray(0, (await fh.read(head, 0, 256, 0)).bytesRead);
  } finally {
    await fh.close();
  }
  if (sniffFormat(head) === "raw") return { kind: "exec" };
  const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(head.toString("latin1").split("\n")[0]);
  if (!shebang) return { kind: "node" };
  const program = path.basename(shebang[1]) === "env" ? shebang[2] ?? "" : path.basename(shebang[1]);
  if (/^node(js)?$/.test(program)) return { kind: "node" };
  return process.platform === "win32" ? { kind: "interpreter", name: program } : { kind: "exec" };
}
