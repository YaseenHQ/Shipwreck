/*
 * Launch safety for registry agents (R7).
 *
 * - The command is absolute and is never a batch file: cmd.exe re-parses
 *   batch arguments, so an argument could become a second command.
 * - Environment entries from the registry (or an auth method) that change
 *   what gets loaded or where traffic goes (PATH, NODE_OPTIONS, LD_*, DYLD_*,
 *   *_PROXY and friends) need the user's confirmation, shown with the args
 *   and env, before the first launch. The confirmation is remembered per
 *   exact args and env.
 */
import * as path from "node:path";
import { sha256Hex } from "./util";

const RISKY_ENV = [
  /^PATH$/i,
  /^PATHEXT$/i,
  /^COMSPEC$/i,
  /^NODE_OPTIONS$/i,
  /^NODE_PATH$/i,
  /^LD_/i,
  /^DYLD_/i,
  /_PROXY$/i,
  /^PYTHON(PATH|HOME|STARTUP)$/i,
];

/** Env keys that need a confirmation before launch. */
export function riskyEnvKeys(env: Record<string, string> | undefined): string[] {
  return Object.keys(env ?? {}).filter((k) => RISKY_ENV.some((r) => r.test(k)));
}

export const isBatchFile = (command: string): boolean => /\.(cmd|bat)$/i.test(command.trim());

/** Throws when a registry agent's launch command is unsafe to start. */
export function assertLaunchable(command: string, name: string): void {
  if (!path.isAbsolute(command)) throw new Error(`${name}'s launch command is not an absolute path. Reinstall it.`);
  if (isBatchFile(command)) throw new Error(`${name} would launch through a batch file, which Shipwreck does not run. Reinstall it.`);
}

export interface LaunchConfirmation {
  /** Env keys that triggered the confirmation. */
  keys: string[];
  args: string[];
  env: Record<string, string>;
  /** Pass back to remember the user's answer for exactly these args and env. */
  token: string;
}

/** The confirmation to show, or `undefined` when none is needed or it was already given (`accepted`). */
export function launchConfirmation(
  args: string[],
  env: Record<string, string> | undefined,
  accepted: string | undefined,
): LaunchConfirmation | undefined {
  const keys = riskyEnvKeys(env);
  if (!keys.length) return undefined;
  const token = sha256Hex(JSON.stringify([args, Object.entries(env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))]));
  if (token === accepted) return undefined;
  return { keys, args, env: env ?? {}, token };
}
