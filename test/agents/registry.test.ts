import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { candidateKeys, detectHost, linuxGlibc, pickDistribution, type HostInfo } from "../../src/agents/platform";
import { aliasMap, compareVersions, parseRegistry } from "../../src/agents/registryDoc";
import { RegistryStore } from "../../src/agents/registryStore";

const fixture = readFileSync(join(__dirname, "fixtures", "registry.json"), "utf8");
const doc = parseRegistry(fixture);
const agent = (id: string) => doc.agents.find((a) => a.id === id)!;

const host = (platform: string, arch: string, glibc = "2.39"): HostInfo => detectHost(platform, arch, () => (glibc ? glibc : undefined));
const winArm = host("win32", "arm64");
const macArm = host("darwin", "arm64");
const linuxX64 = host("linux", "x64");
const linuxArm = host("linux", "arm64");
const muslX64 = host("linux", "x64", "");
const winX64 = host("win32", "x64");

describe("registry document", () => {
  it("drops bad entries and duplicate ids, keeps the rest, ignores unknown keys", () => {
    expect(doc.agents.map((a) => a.id)).toEqual(["native-bin", "glibc-only", "x64-only", "npm-agent", "py-at", "py-eq", "query-url", "dup", "dup-v2"]);
    expect(agent("native-bin").version).toBe("1.4.0");
    expect(agent("native-bin").licenseUrl).toBe("https://example.com/native-bin/LICENSE");
  });

  it("rejects documents that are not registry format 1.x", () => {
    expect(() => parseRegistry(JSON.stringify({ version: "2.0.0", agents: [] }))).toThrow(/Unsupported registry format/);
    expect(() => parseRegistry("{")).toThrow(/not valid JSON/);
  });

  it("compares X.Y.Z numerically", () => {
    expect(compareVersions("2.14.0", "2.9.9")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("latest", "1.0.0")).toBeUndefined();
  });

  it("maps a '(legacy ID)' entry with an identical distribution to its canonical id", () => {
    expect([...aliasMap(doc.agents)]).toEqual([["dup-v2", "dup"]]);
  });
});

describe("platform pick", () => {
  it("maps x64/arm64 and gives other architectures no binary keys", () => {
    expect(candidateKeys(linuxX64).map((k) => k.key)).toEqual(["linux-x86_64"]);
    expect(candidateKeys(host("linux", "ia32"))).toEqual([]);
    expect(pickDistribution(agent("x64-only"), host("win32", "ia32"))).toEqual({ kind: "none", reason: "No build for win32-ia32" });
  });

  it("uses only -musl keys on musl, else falls back to npx, else is unavailable", () => {
    expect(pickDistribution(agent("native-bin"), muslX64)).toMatchObject({ kind: "binary", key: "linux-x86_64-musl" });
    expect(pickDistribution(agent("glibc-only"), muslX64)).toMatchObject({ kind: "npx", package: "@example/glibc-only@2.0.1" });
    expect(pickDistribution(agent("x64-only"), muslX64)).toEqual({ kind: "none", reason: "No build for linux-x86_64-musl" });
  });

  it("tells glibc from musl by ldd and builds the process report only when ldd says neither", () => {
    const report = vi.fn(() => "2.39");
    const glibcLdd = "#!/bin/bash\n# This file is part of the GNU C Library.\n";
    const muslLdd = "#!/bin/sh\nexec /lib/ld-musl-x86_64.so.1 --list \"$@\"\n";
    expect(linuxGlibc(() => glibcLdd, report)).toBeTruthy();
    expect(linuxGlibc(() => muslLdd, report)).toBeUndefined();
    expect(linuxGlibc(() => "\x7fELF...musl libc (x86_64)...", report)).toBeUndefined();
    expect(report).not.toHaveBeenCalled();
    expect(linuxGlibc(() => undefined, report)).toBe("2.39");
    expect(linuxGlibc(() => "#!/bin/sh\necho unknown\n", () => undefined)).toBeUndefined();
    expect(report).toHaveBeenCalledTimes(1);
    expect(detectHost("linux", "x64", () => linuxGlibc(() => muslLdd, report)).musl).toBe(true);
  });

  it("emulates x86_64 on Windows and macOS arm64 only as a last resort", () => {
    expect(pickDistribution(agent("native-bin"), winArm)).toMatchObject({ kind: "binary", key: "windows-aarch64", emulated: false });
    expect(pickDistribution(agent("glibc-only"), winArm)).toMatchObject({ kind: "npx" });
    expect(pickDistribution(agent("x64-only"), winArm)).toMatchObject({ kind: "binary", key: "windows-x86_64", emulated: true });
    expect(pickDistribution(agent("x64-only"), macArm)).toMatchObject({ kind: "binary", key: "darwin-x86_64", emulated: true });
    expect(pickDistribution(agent("x64-only"), linuxArm)).toEqual({ kind: "none", reason: "No build for linux-aarch64" });
  });

  it("prefers a native binary over npx and npx over uvx", () => {
    expect(pickDistribution(agent("glibc-only"), winX64)).toMatchObject({ kind: "binary", key: "windows-x86_64" });
    expect(pickDistribution(agent("py-eq"), winX64)).toMatchObject({ kind: "uvx", package: "py-eq==0.10.66" });
  });
});

/* ---------- RegistryStore ---------- */

interface Served {
  status: number;
  body?: string;
  etag?: string;
}

function fakeFetch(serve: (headers: Record<string, string>) => Served | Error) {
  const calls: Record<string, string>[] = [];
  const fn = (async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push(headers);
    const r = serve(headers);
    if (r instanceof Error) throw r;
    return new Response(r.status === 304 ? null : r.body, { status: r.status, headers: r.etag ? { etag: r.etag } : {} });
  }) as typeof fetch;
  return { fn, calls };
}

describe("RegistryStore", () => {
  let dir: string;
  let now: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sw-registry-"));
    now = 1_000_000;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const store = (f: typeof fetch) => new RegistryStore({ dir, url: () => "https://registry.test/registry.json", fetch: f, now: () => now });
  const changes = (s: RegistryStore) => {
    const seen = { n: 0 };
    s.onDidChange(() => seen.n++);
    return seen;
  };

  it("does nothing on construction; the first fetch stores the catalog and fires once", async () => {
    const net = fakeFetch(() => ({ status: 200, body: fixture, etag: '"v1"' }));
    const s = store(net.fn);
    const seen = changes(s);
    expect(net.calls).toHaveLength(0);
    expect(s.agents()).toEqual([]);
    expect(s.status()).toMatchObject({ hasCatalog: false });

    await s.revalidate("picker");
    expect(net.calls).toHaveLength(1);
    expect(seen.n).toBe(1);
    expect(s.agents()).toHaveLength(9);
  });

  it("shares the check across windows: a second store inside 10 min makes no request", async () => {
    const net = fakeFetch(() => ({ status: 200, body: fixture, etag: '"v1"' }));
    await store(net.fn).revalidate("picker");
    now += 5 * 60_000;
    const other = store(net.fn);
    await other.revalidate("picker");
    await other.revalidate("view");
    expect(net.calls).toHaveLength(1);
    expect(other.agents()).toHaveLength(9);

    // A forced check that arrives while a skipped one is in flight still goes out.
    await Promise.all([other.revalidate("picker"), other.revalidate("force")]);
    expect(net.calls).toHaveLength(2);
  });

  it("revalidates with If-None-Match; a 304 or an unchanged 200 rewrites no body and fires nothing", async () => {
    let reply: Served = { status: 200, body: fixture, etag: '"v1"' };
    const net = fakeFetch(() => reply);
    await store(net.fn).revalidate("force");
    const bodyFile = join(dir, "registry.json");
    const written = statSync(bodyFile).mtimeMs;

    const s = store(net.fn);
    const seen = changes(s);
    s.agents();
    reply = { status: 304 };
    await s.revalidate("force");
    expect(net.calls[1]["if-none-match"]).toBe('"v1"');
    reply = { status: 200, body: fixture, etag: '"v2"' };
    await s.revalidate("force");
    expect(seen.n).toBe(0);
    expect(statSync(bodyFile).mtimeMs).toBe(written);

    reply = { status: 200, body: fixture.replace("Native Bin", "Native Bin 2"), etag: '"v3"' };
    await s.revalidate("force");
    expect(seen.n).toBe(1);
    expect(s.agent("native-bin")?.name).toBe("Native Bin 2");
  });

  it("keeps the cached catalog when the network fails or serves an unsupported format", async () => {
    let fail: Error | Served = { status: 200, body: fixture };
    const net = fakeFetch(() => fail);
    const s = store(net.fn);
    await s.revalidate("force");

    fail = new Error("getaddrinfo ENOTFOUND");
    await s.revalidate("force");
    expect(s.agents()).toHaveLength(9);
    expect(s.status()).toMatchObject({ hasCatalog: true, error: expect.stringMatching(/ENOTFOUND/) });

    fail = { status: 200, body: JSON.stringify({ version: "2.0.0", agents: [] }) };
    await s.revalidate("force");
    expect(s.agents()).toHaveLength(9);
    expect(s.status().error).toMatch(/Unsupported registry format/);
  });

  it("reports an error with no catalog when the first fetch fails, and recovers on retry", async () => {
    let up = false;
    const net = fakeFetch(() => (up ? { status: 200, body: fixture } : { status: 503 }));
    const s = store(net.fn);
    await s.revalidate("picker");
    expect(s.status()).toMatchObject({ hasCatalog: false, error: expect.stringMatching(/HTTP 503/) });
    up = true;
    await s.revalidate("picker");
    expect(s.status()).toMatchObject({ hasCatalog: true });
    expect(s.status().error).toBeUndefined();
  });
});
