/*
 * Python agents are installed once with `uv tool install` into a folder
 * Shipwreck owns (UV_TOOL_DIR and UV_TOOL_BIN_DIR under the agent's install
 * folder; the user's uv tool dir and PATH are never touched), then launched
 * with the tool's venv python directly:
 *   python -I -c "<call the console-script entry point>" ...args
 * `-I` keeps the workspace (cwd), PYTHONPATH and user site out of the import
 * path. When the entry point cannot be read, the tool's own launcher in
 * `bin/` is used instead.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { run, which } from "./util";

/** `pkg@1.2.3` → `pkg==1.2.3`; `pkg==1.2.3` is kept. */
export function uvSpec(pkg: string): string {
  return pkg.includes("==") ? pkg : pkg.replace(/@(?=[^@]+$)/, "==");
}

const normalize = (name: string) => name.replace(/[-_.]+/g, "-").toLowerCase();

/** Distribution name of a spec: `fast-agent-acp[x]==0.1` → `fast-agent-acp`. */
export const uvPackageName = (spec: string): string => spec.split(/[[=<>!~@;\s]/)[0];

export interface UvLaunch {
  command: string;
  args: string[];
}

export interface UvInstallOptions {
  /** Registry `uvx.package`. */
  spec: string;
  /** The agent's install folder (final location: venvs are not relocatable). */
  dir: string;
  uv?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export async function uvInstall(o: UvInstallOptions): Promise<UvLaunch> {
  const uv = o.uv ?? which("uv");
  if (!uv) throw new Error("This agent is distributed with uv, but uv was not found on PATH.");
  const toolDir = path.join(o.dir, "tools");
  const binDir = path.join(o.dir, "bin");
  await fsp.mkdir(o.dir, { recursive: true });
  await run(uv, ["tool", "install", uvSpec(o.spec)], {
    cwd: o.dir,
    signal: o.signal,
    env: { ...(o.env ?? process.env), UV_TOOL_DIR: toolDir, UV_TOOL_BIN_DIR: binDir, UV_NO_PROGRESS: "1" },
  });
  return uvLaunch(o.dir, uvPackageName(o.spec));
}

/** How to start an installed tool. */
export async function uvLaunch(dir: string, name: string): Promise<UvLaunch> {
  const toolDir = path.join(dir, "tools");
  const venvs = (await fsp.readdir(toolDir, { withFileTypes: true })).filter((d) => d.isDirectory());
  const venv = path.join(toolDir, (venvs.find((d) => normalize(d.name) === normalize(name)) ?? venvs[0])?.name ?? normalize(name));
  const win = process.platform === "win32";
  const python = win ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python");
  const scripts = await consoleScripts(venv, name);
  const script = scripts.get(normalize(name)) ?? (scripts.size === 1 ? [...scripts.values()][0] : undefined);
  if (script && fs.existsSync(python)) {
    const code =
      "import sys,functools,importlib;" +
      `f=functools.reduce(getattr,${JSON.stringify(script.attr)}.split('.'),importlib.import_module(${JSON.stringify(script.module)}));` +
      `sys.argv[0]=${JSON.stringify(script.name)};sys.exit(f())`;
    return { command: python, args: ["-I", "-c", code] };
  }
  const exe = path.join(dir, "bin", win ? `${name}.exe` : name);
  if (fs.existsSync(exe)) return { command: exe, args: [] };
  throw new Error(`uv installed ${name}, but it has no command to run.`);
}

interface ConsoleScript {
  name: string;
  module: string;
  attr: string;
}

/** `[console_scripts]` of the package's dist-info, keyed by normalized script name. */
async function consoleScripts(venv: string, name: string): Promise<Map<string, ConsoleScript>> {
  const out = new Map<string, ConsoleScript>();
  const libs = [path.join(venv, "Lib", "site-packages")];
  try {
    for (const d of await fsp.readdir(path.join(venv, "lib"))) {
      if (/^python3/.test(d)) libs.push(path.join(venv, "lib", d, "site-packages"));
    }
  } catch {
    /* Windows layout */
  }
  for (const lib of libs) {
    let entries: string[];
    try {
      entries = await fsp.readdir(lib);
    } catch {
      continue;
    }
    const info = entries.find((e) => e.endsWith(".dist-info") && normalize(e.replace(/-[^-]+\.dist-info$/, "")) === normalize(name));
    if (!info) continue;
    let text: string;
    try {
      text = await fsp.readFile(path.join(lib, info, "entry_points.txt"), "utf8");
    } catch {
      return out;
    }
    let section = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      const head = /^\[(.+)\]$/.exec(line);
      if (head) section = head[1].trim();
      else if (section === "console_scripts") {
        const m = /^([\w.-]+)\s*=\s*([\w.]+)\s*:\s*([\w.]+)\s*(\[.*\])?$/.exec(line);
        if (m) out.set(normalize(m[1]), { name: m[1], module: m[2], attr: m[3] });
      }
    }
    return out;
  }
  return out;
}
