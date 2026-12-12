import { ChildProcess, spawn, spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

function envVar(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== "win32") return env[key];
  return Object.entries(env)
    .filter(([k]) => k.toUpperCase() === key)
    .pop()?.[1];
}

/**
 * An executable's absolute path, searched in absolute PATH folders only.
 * Spawning a bare name on Windows would also search the working directory,
 * which can be a workspace that ships its own git.exe or npx.cmd.
 */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let exts = [""];
  if (process.platform === "win32") {
    const pathext = (envVar(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
    const ext = path.extname(name).toUpperCase();
    if (!ext || !pathext.some((e) => e.toUpperCase() === ext)) exts = pathext;
  }
  for (const dir of (envVar(env, "PATH") ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

export function resolveCommand(command: string, env?: NodeJS.ProcessEnv): string {
  if (/[\\/]/.test(command)) return command;
  const found = findOnPath(command, { ...process.env, ...env });
  if (!found) throw new Error(`${command}: command not found on PATH`);
  return found;
}

/**
 * Quote a single argument for cmd.exe. Follows MSVC CommandLineToArgvW rules
 * (backslashes escape backslashes before quotes; quotes are doubled-escaped).
 */
function quoteCmdArg(arg: string): string {
  if (!/[\s"&|<>^%!()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)("|$)/g, (_m, bs: string, end: string) => bs + bs + (end ? '\\"' : ''))}"`;
}

function needsCmdShim(command: string): boolean {
  if (process.platform !== "win32") return false;
  if (/\.(cmd|bat)$/i.test(command)) return true;
  // Bare tool names that resolve to .cmd shims on PATH (npm-installed runners).
  if (!/[\\/]/.test(command) && !/\.(exe|com)$/i.test(command)) return true;
  return false;
}

/**
 * Spawn a process robustly across platforms. On Windows, `.cmd`/`.bat` files
 * and PATH-resolved shim names (e.g. `npx`) are wrapped in cmd.exe.
 */
export function spawnProcess(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ChildProcess {
  const env = { ...process.env, ...options.env };

  if (needsCmdShim(command)) {
    const cmdline = `${quoteCmdArg(command)} ${args.map(quoteCmdArg).join(" ")}`.trim();
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${cmdline}"`], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(command, args, {
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

const TASKKILL = process.platform === "win32"
  ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`
  : undefined;

/** Kill a process and (on Windows) its whole tree. The tree is walked while the
 *  root is still alive: killing the root first orphans every descendant, so
 *  taskkill /T would find nothing. Synchronous so it also completes during
 *  extension-host shutdown. */
export function killProcessTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (TASKKILL && child.pid) {
      spawnSync(TASKKILL, ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    }
    child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}
