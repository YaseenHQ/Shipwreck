/*
 * Which registry distribution runs on this machine.
 *
 * Platform keys are `<os>-<arch>[-musl]`: os is windows, darwin or linux;
 * arch is x86_64 or aarch64. Rules (registry FORMAT.md):
 * - Only x64 and arm64 hosts have builds; anything else has no binary.
 * - On musl Linux only `-musl` keys apply; without one, use npx or uvx.
 * - Windows and macOS on arm64 can run x86_64 builds under emulation.
 *
 * Preference: native binary, npx, uvx, emulated binary.
 */
import * as fs from "node:fs";
import type { RegistryAgent, RegistryBinaryTarget, RegistryPackageDist } from "./registryDoc";

export interface HostInfo {
  os?: "windows" | "darwin" | "linux";
  arch?: "x86_64" | "aarch64";
  /** Linux with musl libc (see `linuxGlibc`). */
  musl: boolean;
  /** Node's `platform-arch`, for messages about unsupported hosts. */
  raw: string;
}

let cachedHost: HostInfo | undefined;

/** This process's host, computed once. */
export function currentHost(): HostInfo {
  return (cachedHost ??= detectHost(process.platform, process.arch, () => linuxGlibc(readLdd, reportGlibc)));
}

/**
 * A truthy glibc marker on glibc Linux, undefined on musl. `ldd` answers in
 * well under a millisecond: on glibc it is a script naming the GNU C
 * Library, on musl it is (or runs) the musl loader. Only when it says
 * neither does the process report decide; building that report walks every
 * handle and shared library, which costs milliseconds on the activation path.
 */
export function linuxGlibc(ldd: () => string | undefined, report: () => string | undefined): string | undefined {
  const text = ldd();
  if (text?.includes("musl")) return undefined;
  if (text && /GNU C Library|GLIBC|glibc/.test(text)) return "ldd";
  return report();
}

function readLdd(): string | undefined {
  try {
    return fs.readFileSync("/usr/bin/ldd", "latin1");
  } catch {
    return undefined;
  }
}

function reportGlibc(): string | undefined {
  const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header;
  return header?.glibcVersionRuntime;
}

export function detectHost(platform: string, arch: string, glibcVersion: () => string | undefined): HostInfo {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
  const a = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : undefined;
  return { os, arch: a, musl: os === "linux" && !glibcVersion(), raw: `${platform}-${arch}` };
}

export interface TargetKey {
  key: string;
  emulated: boolean;
}

/** Binary keys to try, best first. Empty on unsupported hosts. */
export function candidateKeys(h: HostInfo): TargetKey[] {
  if (!h.os || !h.arch) return [];
  if (h.os === "linux") return [{ key: `linux-${h.arch}${h.musl ? "-musl" : ""}`, emulated: false }];
  const native = { key: `${h.os}-${h.arch}`, emulated: false };
  return h.arch === "aarch64" ? [native, { key: `${h.os}-x86_64`, emulated: true }] : [native];
}

/** Display name of the host's platform key ("linux-aarch64-musl", "freebsd-x64"). */
export function hostLabel(h: HostInfo): string {
  if (!h.os || !h.arch) return h.raw;
  return candidateKeys(h)[0].key;
}

export type DistPick =
  | { kind: "binary"; key: string; target: RegistryBinaryTarget; emulated: boolean }
  | ({ kind: "npx" } & RegistryPackageDist)
  | ({ kind: "uvx" } & RegistryPackageDist)
  | { kind: "none"; reason: string };

export function pickDistribution(agent: RegistryAgent, h: HostInfo): DistPick {
  const d = agent.distribution;
  const keys = candidateKeys(h);
  const binary = (emulated: boolean): DistPick | undefined => {
    for (const k of keys) {
      const target = k.emulated === emulated ? d.binary?.[k.key] : undefined;
      if (target) return { kind: "binary", key: k.key, target, emulated };
    }
    return undefined;
  };
  const pick =
    binary(false) ??
    (d.npx && { kind: "npx" as const, ...d.npx }) ??
    (d.uvx && { kind: "uvx" as const, ...d.uvx }) ??
    binary(true);
  if (pick) return pick;
  return { kind: "none", reason: `No build for ${hostLabel(h)}` };
}
