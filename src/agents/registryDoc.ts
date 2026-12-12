/*
 * The ACP registry document (`registry/v1/latest/registry.json`), parsed
 * leniently: a bad entry is dropped, the rest are kept, unknown keys (such as
 * `extensions`) are ignored. The published document does not satisfy its own
 * `registry.schema.json` (`additionalProperties: false`), so it is never
 * validated against that schema.
 */
import { isSafeSegment } from "./util";

export interface RegistryBinaryTarget {
  /** https URL of an archive or a raw executable; the format is sniffed, never taken from the URL. */
  archive: string;
  /** Relative path of the executable inside the archive. */
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  /** Lower-case hex. Absent on some targets: such installs are recorded as unverified. */
  sha256?: string;
}

export interface RegistryPackageDist {
  /** Pinned: `pkg@X.Y.Z`, `@scope/pkg@X.Y.Z` or (uvx) `pkg==X.Y.Z`. */
  package: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface RegistryDistribution {
  npx?: RegistryPackageDist;
  uvx?: RegistryPackageDist;
  /** Keyed by platform: `windows-x86_64`, `linux-aarch64-musl`, … */
  binary?: Record<string, RegistryBinaryTarget>;
}

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description?: string;
  license?: string;
  /** Terms to show before install (`license_url`). */
  licenseUrl?: string;
  website?: string;
  repository?: string;
  authors?: string[];
  icon?: string;
  distribution: RegistryDistribution;
}

export interface RegistryDocument {
  version: string;
  agents: RegistryAgent[];
}

/** Only registry format 1.x is understood; anything else keeps the cached copy. */
export const SUPPORTED_DOC_VERSION = /^1\./;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
const https = (v: unknown): string | undefined => {
  const s = str(v);
  if (!s) return undefined;
  try {
    return new URL(s).protocol === "https:" ? s : undefined;
  } catch {
    return undefined;
  }
};

/** `undefined` when absent, `null` when present but malformed (the owner is then dropped). */
function strings(v: unknown): string[] | undefined | null {
  if (v === undefined) return undefined;
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
}

function env(v: unknown): Record<string, string> | undefined | null {
  if (v === undefined) return undefined;
  if (!isObj(v)) return null;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return null;
    out[k] = x;
  }
  return out;
}

function packageDist(v: unknown): RegistryPackageDist | undefined {
  if (!isObj(v)) return undefined;
  const pkg = str(v.package);
  const args = strings(v.args);
  const e = env(v.env);
  if (!pkg || args === null || e === null || /\s/.test(pkg)) return undefined;
  return { package: pkg, ...(args && { args }), ...(e && { env: e }) };
}

function binaryTarget(v: unknown): RegistryBinaryTarget | undefined {
  if (!isObj(v)) return undefined;
  const archive = https(v.archive);
  const cmd = str(v.cmd);
  const args = strings(v.args);
  const e = env(v.env);
  if (!archive || !cmd || args === null || e === null) return undefined;
  let sha256: string | undefined;
  if (v.sha256 !== undefined) {
    // A malformed digest is not "no digest": drop the target rather than install it unverified.
    if (typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(v.sha256)) return undefined;
    sha256 = v.sha256.toLowerCase();
  }
  return { archive, cmd, ...(args && { args }), ...(e && { env: e }), ...(sha256 && { sha256 }) };
}

function distribution(v: unknown): RegistryDistribution | undefined {
  if (!isObj(v)) return undefined;
  const out: RegistryDistribution = {};
  const npx = packageDist(v.npx);
  const uvx = packageDist(v.uvx);
  if (npx) out.npx = npx;
  if (uvx) out.uvx = uvx;
  if (isObj(v.binary)) {
    const targets: Record<string, RegistryBinaryTarget> = {};
    for (const [key, t] of Object.entries(v.binary)) {
      const target = binaryTarget(t);
      if (target && /^[a-z0-9_-]+$/.test(key)) targets[key] = target;
    }
    if (Object.keys(targets).length) out.binary = targets;
  }
  return out.npx || out.uvx || out.binary ? out : undefined;
}

/** One registry entry, or `undefined` when it is unusable. */
export function parseAgent(v: unknown): RegistryAgent | undefined {
  if (!isObj(v)) return undefined;
  const id = str(v.id);
  const name = str(v.name);
  const version = str(v.version);
  const dist = distribution(v.distribution);
  if (!id || !/^[a-z0-9][a-z0-9._-]*$/i.test(id) || !isSafeSegment(id) || !name || !isSafeSegment(version) || !dist) {
    return undefined;
  }
  const authors = strings(v.authors);
  return {
    id,
    name,
    version: version!,
    distribution: dist,
    ...(str(v.description) && { description: str(v.description) }),
    ...(str(v.license) && { license: str(v.license) }),
    ...(https(v.license_url) && { licenseUrl: https(v.license_url) }),
    ...(https(v.website) && { website: https(v.website) }),
    ...(https(v.repository) && { repository: https(v.repository) }),
    ...(authors && { authors }),
    ...(str(v.icon) && { icon: str(v.icon) }),
  };
}

/**
 * Parse a registry body. Throws when the document as a whole is unusable
 * (bad JSON, a major version other than 1, no `agents` array); drops
 * individual bad entries and duplicate ids.
 */
export function parseRegistry(text: string): RegistryDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("The registry document is not valid JSON.");
  }
  if (!isObj(raw)) throw new Error("The registry document is not an object.");
  const version = typeof raw.version === "string" ? raw.version : "";
  if (!SUPPORTED_DOC_VERSION.test(version)) {
    throw new Error(`Unsupported registry format ${JSON.stringify(raw.version)}; this version of Shipwreck reads 1.x.`);
  }
  if (!Array.isArray(raw.agents)) throw new Error("The registry document has no agents list.");
  const seen = new Set<string>();
  const agents: RegistryAgent[] = [];
  for (const a of raw.agents) {
    const agent = parseAgent(a);
    if (!agent || seen.has(agent.id)) continue;
    seen.add(agent.id);
    agents.push(agent);
  }
  return { version, agents };
}

/* ---------- versions ---------- */

const triple = (v: string | undefined) => {
  const m = v ? /^(\d+)\.(\d+)\.(\d+)/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};

/** Numeric `X.Y.Z` comparison: negative, 0 or positive; `undefined` when either side is not `X.Y.Z`. */
export function compareVersions(a: string | undefined, b: string | undefined): number | undefined {
  const x = triple(a);
  const y = triple(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** True when `latest` is numerically newer than `installed`. */
export const isNewer = (latest: string | undefined, installed: string | undefined): boolean =>
  (compareVersions(latest, installed) ?? 0) > 0;

/* ---------- compatibility ids ---------- */

const LEGACY_NAME = /\(legacy(?: id)?\)\s*$/i;

/**
 * Compatibility ids: an entry named "… (legacy ID)" whose distribution is
 * identical to another entry's is a copy kept for old installs. Returns
 * alias id → canonical id. The registry has no alias field, so this is a
 * heuristic on the published shape.
 */
export function aliasMap(agents: readonly RegistryAgent[]): Map<string, string> {
  const byDist = new Map<string, string>();
  for (const a of agents) {
    if (!LEGACY_NAME.test(a.name)) byDist.set(JSON.stringify(a.distribution), a.id);
  }
  const out = new Map<string, string>();
  for (const a of agents) {
    if (!LEGACY_NAME.test(a.name)) continue;
    const canonical = byDist.get(JSON.stringify(a.distribution));
    if (canonical && canonical !== a.id) out.set(a.id, canonical);
  }
  return out;
}
