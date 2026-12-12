/**
 * Agent and client-terminal processes, contained so nothing outlives the
 * extension host.
 *
 * Windows: each process runs under `shipwreck-launch.exe`, which puts the
 * command and all its descendants in a Job Object with KILL_ON_JOB_CLOSE and
 * no breakaway. The launcher is a normal (non-detached) child, so if the
 * host dies for any reason the launcher dies with it, its job handle closes
 * and the kernel ends the whole tree. Stopping is killing the launcher.
 * Without the launcher exe, the tree is killed with an awaited
 * `taskkill /T /F` on the live root, before the root itself is killed.
 *
 * POSIX: each process leads its own process group; stopping signals the
 * group (TERM, then KILL after 1.5 s).
 *
 * Shutdown order (`stop`): end stdin (the ACP shutdown signal), wait up to
 * the grace period, then kill the tree; resolves only when the root exited.
 */
import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Client terminals get no stdin. Default `pipe`. */
  stdin?: "pipe" | "ignore";
  /**
   * Path of `shipwreck-launch.exe`; `null` disables it. Default: the exe
   * next to the extension bundle for this architecture, when present.
   */
  launcher?: string | null;
  /**
   * Preload for node-launched agents that exits 2 s after stdin ends or
   * when the parent is gone (`native/watchdog/agentWatchdog.cjs`).
   */
  watchdog?: string;
  /**
   * Windows: run this whole command line as `%ComSpec% /d /s /c "<line>"`,
   * passed on verbatim (no per-argument quoting, which cmd.exe does not
   * undo); `command` must be ComSpec and `args` empty. Use `shellProcess`.
   */
  cmdLine?: string;
}

export interface ProcessExit {
  code: number | null;
  signal: string | null;
}

const STDERR_TAIL = 16 * 1024;
const KILL_WAIT_MS = 5000;
const POSIX_KILL_AFTER_MS = 1500;

/* ---------------- command resolution ---------------- */

function envVar(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (process.platform !== "win32") return env[key];
  return Object.entries(env)
    .filter(([k]) => k.toUpperCase() === key)
    .pop()?.[1];
}

/**
 * An executable's absolute path, searched in absolute PATH folders only:
 * spawning a bare name on Windows would also search the working directory,
 * which can be a workspace that ships its own `git.exe` or `npx.cmd`.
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

/** Absolute command: paths are taken as given, bare names are looked up on PATH (never in cwd). */
export function resolveCommand(command: string, env?: Record<string, string>): string {
  if (/[\\/]/.test(command)) return command;
  const found = findOnPath(command, { ...process.env, ...env });
  if (!found) throw new Error(`${command}: command not found on PATH`);
  return found;
}

let launcherCache: string | null | undefined;

/** The launcher exe shipped next to the bundle, if any (Windows only). */
export function defaultLauncher(): string | null {
  if (launcherCache !== undefined) return launcherCache;
  if (process.platform !== "win32") return (launcherCache = null);
  const file = path.join(__dirname, `shipwreck-launch-${process.arch}.exe`);
  return (launcherCache = fs.existsSync(file) ? file : null);
}

const taskkillPath = () => path.join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "taskkill.exe");

/** Quote one argument for cmd.exe (MSVC CommandLineToArgvW rules plus cmd metacharacters). */
function quoteCmdArg(arg: string): string {
  if (arg && !/[\s"&|<>^%!(),;=]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)("|$)/g, (_m, bs: string, end: string) => bs + bs + (end ? '\\"' : ""))}"`;
}

const isNode = (command: string) => /^node(\.exe)?$/i.test(path.basename(command));

/**
 * A whole command line run by the system shell: `/bin/sh -c`, or on
 * Windows `%ComSpec% /d /s /c` with the line passed verbatim. cmd.exe looks
 * in the working directory before PATH; NoDefaultCurrentDirectoryInExePath
 * turns that off, for the line and everything it starts, so a workspace
 * `git.cmd` cannot stand in for git.
 */
export function shellProcess(line: string, o: Omit<SpawnOptions, "cmdLine" | "watchdog"> = {}): AgentProcess {
  if (process.platform !== "win32") return new AgentProcess("/bin/sh", ["-c", line], o);
  const env = { ...o.env, NoDefaultCurrentDirectoryInExePath: "1" };
  return new AgentProcess(process.env.ComSpec || path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), [], { ...o, env, cmdLine: line });
}

/* ---------------- the process ---------------- */

export class AgentProcess {
  private readonly child: ChildProcess;
  private stderrBuf = "";
  private exitInfo: ProcessExit | undefined;
  private stopping: Promise<void> | undefined;
  /** Settles once the root process exited (or failed to start). */
  readonly exited: Promise<ProcessExit>;
  /** Resolves when the OS started the process; rejects if it could not start. */
  readonly spawned: Promise<void>;
  /** Contained by the launcher's job (Windows). */
  readonly contained: boolean;

  constructor(command: string, args: readonly string[], o: SpawnOptions = {}) {
    const env = { ...process.env, ...o.env };
    const resolved = resolveCommand(command, o.env);
    const launcher = o.launcher === undefined ? defaultLauncher() : o.launcher;
    let file = resolved;
    let argv = [...args];
    if (o.watchdog && isNode(resolved) && fs.existsSync(o.watchdog)) argv = ["--require", o.watchdog, ...argv];
    const stdio: ("pipe" | "ignore")[] = [o.stdin ?? "pipe", "pipe", "pipe"];
    let verbatim = false;
    let argv0: string | undefined;
    this.contained = false;
    if (process.platform === "win32" && o.cmdLine !== undefined) {
      // argv[0] is quoted by hand: verbatim arguments leave it as given.
      verbatim = true;
      if (launcher) {
        file = launcher;
        argv = ["--cmdline", o.cmdLine];
        this.contained = true;
      } else {
        argv = ["/d", "/s", "/c", `"${o.cmdLine}"`];
      }
      argv0 = `"${file}"`;
    } else if (process.platform === "win32" && launcher) {
      // The launcher runs `.cmd`/`.bat` targets through ComSpec inside the job.
      argv = [file, ...argv];
      file = launcher;
      this.contained = true;
    } else if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
      const line = [resolved, ...argv].map(quoteCmdArg).join(" ");
      file = process.env.ComSpec || "cmd.exe";
      argv = ["/d", "/s", "/c", `"${line}"`];
      verbatim = true;
    }
    this.child = spawn(file, argv, {
      argv0,
      cwd: o.cwd,
      env,
      stdio,
      windowsHide: true,
      windowsVerbatimArguments: verbatim,
      // A POSIX process group, so the whole tree can be signalled.
      detached: process.platform !== "win32",
    });
    this.spawned = new Promise<void>((resolve, reject) => {
      this.child.once("spawn", () => resolve());
      this.child.once("error", reject);
    });
    this.spawned.catch(() => undefined);
    this.exited = new Promise<ProcessExit>((resolve) => {
      const done = (e: ProcessExit) => {
        if (this.exitInfo) return;
        this.exitInfo = e;
        resolve(e);
      };
      this.child.once("exit", (code, signal) => done({ code, signal }));
      this.child.once("error", () => done({ code: null, signal: null }));
    });
    this.child.stderr?.on("data", (d: Buffer) => {
      this.stderrBuf = (this.stderrBuf + d.toString("utf8")).slice(-STDERR_TAIL);
    });
    // A closed stdin (the agent exited) must not crash the host.
    this.child.stdin?.on("error", () => undefined);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get stdin() {
    return this.child.stdin;
  }

  get stdout() {
    return this.child.stdout!;
  }

  get stderr() {
    return this.child.stderr!;
  }

  get hasExited(): boolean {
    return this.exitInfo !== undefined;
  }

  stderrTail(): string {
    return this.stderrBuf.trim();
  }

  /** End stdin; a well-behaved agent exits on EOF. */
  endInput(): void {
    try {
      this.child.stdin?.end();
    } catch {
      /* already closed */
    }
  }

  /**
   * Graceful stop: EOF, at most `graceMs` for the agent to exit, then the
   * tree is killed. Resolves when the root process has exited.
   */
  stop(graceMs = 1500): Promise<void> {
    this.stopping ??= (async () => {
      if (this.hasExited && this.contained) return; // the job died with the launcher
      this.endInput();
      const exitedInTime = await Promise.race([
        this.exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), graceMs).unref?.()),
      ]);
      if (!exitedInTime || !this.contained) await this.killTree();
    })();
    return this.stopping;
  }

  /** Kill the whole tree now; resolves when the root exited. */
  async kill(): Promise<void> {
    await this.killTree();
  }

  private async killTree(): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
      if (!this.contained && !this.hasExited) {
        // Without a job: walk the tree while the root is still alive, then kill the root.
        await new Promise<void>((resolve) => {
          const tk = spawn(taskkillPath(), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          tk.once("exit", () => resolve());
          tk.once("error", () => resolve());
        });
      }
      if (!this.hasExited) this.child.kill();
    } else {
      const group = (sig: NodeJS.Signals) => {
        try {
          process.kill(-pid, sig);
        } catch {
          /* group gone */
        }
      };
      group("SIGTERM");
      const t = setTimeout(() => group("SIGKILL"), POSIX_KILL_AFTER_MS);
      await Promise.race([this.exited, new Promise((r) => setTimeout(r, POSIX_KILL_AFTER_MS + 100))]);
      clearTimeout(t);
      // Descendants that ignored TERM.
      group("SIGKILL");
    }
    await Promise.race([this.exited, new Promise((r) => setTimeout(r, KILL_WAIT_MS).unref?.())]);
  }
}
