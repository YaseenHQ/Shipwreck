import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentInstaller, INSTALLED_KEY } from "../../src/agents/agentInstaller";
import { AgentCatalog } from "../../src/agents/descriptors";
import { IconStore } from "../../src/agents/iconStore";
import { detectHost } from "../../src/agents/platform";
import { ProfileCache } from "../../src/agents/profileCache";
import { RegistryStore } from "../../src/agents/registryStore";
import { AgentService } from "../../src/agents/service";
import { sanitizeSvg, svgIsMono } from "../../src/agents/svg";
import type { MementoLike } from "../../src/agents/util";
import type { AgentProfile } from "../../src/protocol";
import { FakeClock } from "../helpers/fakeClock";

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

const REGISTRY_URL = "https://registry.test/registry.json";
const registryBody = readFileSync(join(__dirname, "fixtures", "registry.json"), "utf8");
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path fill="currentColor" d="M0 0h16v16H0z"/></svg>';

/** A fetch that serves the registry and icons, and records every request. */
function net(icons: Record<string, { status: number; body?: string; etag?: string }> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, headers });
    if (url === REGISTRY_URL) return new Response(registryBody, { status: 200, headers: { etag: '"r1"' } });
    const r = icons[url] ?? { status: 404 };
    return new Response(r.status === 304 ? null : r.body ?? "", { status: r.status, headers: r.etag ? { etag: r.etag } : {} });
  }) as typeof fetch;
  return { fn, calls, urls: () => calls.map((c) => c.url) };
}

describe("SVG sanitizer", () => {
  it("strips scripts, event handlers, foreign objects and external references", () => {
    const cases: [string, RegExp][] = [
      ['<svg><script>alert(1)</script><path/></svg>', /<script/i],
      ["<svg><script>alert(1)", /<script/i],
      ['<svg/onload="alert(1)"><path/></svg>', /onload/i],
      ['<svg><a xlink:href="javascript:alert(1)"><path/></a></svg>', /javascript/i],
      ["<svg><image href=https://evil.test/x.png /></svg>", /evil\.test/],
      ["<svg><foreignObject><div>x</div></foreignObject></svg>", /foreignObject|<div/i],
      ['<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>', /ENTITY|DOCTYPE/],
    ];
    for (const [input, banned] of cases) expect(sanitizeSvg(input)).not.toMatch(banned);
    expect(sanitizeSvg('<svg><use href="#a"/></svg>')).toContain('href="#a"');
    expect(sanitizeSvg("<html>not an icon</html>")).toBeUndefined();
  });

  it("calls an icon monochrome only when it paints with currentColor or none", () => {
    expect(svgIsMono(ICON)).toBe(true);
    expect(svgIsMono('<svg><path style="fill: #ff0000"/></svg>')).toBe(false);
  });
});

describe("IconStore", () => {
  let dir: string;
  let clock: FakeClock;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sw-icons-"));
    clock = new FakeClock();
    clock.advance(1_000_000);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const store = (f: typeof fetch) => new IconStore({ dir, fetch: f, clock });

  it("fetches an icon once, stores it as a file, and announces changes once per 250 ms burst", async () => {
    const n = net({ "https://i.test/a.svg": { status: 200, body: ICON }, "https://i.test/b.svg": { status: 200, body: ICON.replace("16v16", "8v8") } });
    const icons = store(n.fn);
    let changes = 0;
    icons.onDidChange(() => changes++);
    expect(icons.get("a")).toBeUndefined();
    expect(n.calls).toHaveLength(0);

    icons.ensure("a", "https://i.test/a.svg", { registry: true });
    icons.ensure("a", "https://i.test/a.svg", { registry: true });
    icons.ensure("b", "https://i.test/b.svg", { registry: true });
    await icons.whenIdle();
    icons.ensure("a", "https://i.test/a.svg", { registry: true });
    await icons.whenIdle();
    expect(n.calls).toHaveLength(2);
    expect(readFileSync(icons.get("a")!.path, "utf8")).toBe(ICON);
    expect(icons.get("a")!.mono).toBe(true);

    expect(changes).toBe(0);
    clock.advance(250);
    expect(changes).toBe(1);
  });

  it("does not store oversized icons and does not retry a failed icon on every render", async () => {
    const n = net({ "https://i.test/big.svg": { status: 200, body: `<svg>${"x".repeat(70 * 1024)}</svg>` } });
    const icons = store(n.fn);
    icons.ensure("big", "https://i.test/big.svg");
    await icons.whenIdle();
    icons.ensure("big", "https://i.test/big.svg");
    await icons.whenIdle();
    expect(icons.get("big")).toBeUndefined();
    expect(n.calls).toHaveLength(1);
  });

  it("revalidates a stored registry icon only when the registry changed and the icon is over 7 days old", async () => {
    const n = net({ "https://i.test/a.svg": { status: 200, body: ICON, etag: '"i1"' } });
    const icons = store(n.fn);
    icons.ensure("a", "https://i.test/a.svg", { registry: true, registryHash: "h1" });
    await icons.whenIdle();

    clock.advance(24 * 3600_000);
    icons.ensure("a", "https://i.test/a.svg", { registry: true, registryHash: "h2" });
    await icons.whenIdle();
    expect(n.calls).toHaveLength(1);

    clock.advance(8 * 24 * 3600_000);
    icons.ensure("a", "https://i.test/a.svg", { registry: true, registryHash: "h2" });
    await icons.whenIdle();
    expect(n.calls).toHaveLength(2);
    expect(n.calls[1].headers["if-none-match"]).toBe('"i1"');
  });
});

describe("AgentCatalog", () => {
  let root: string;
  let state: Memento;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sw-catalog-"));
    state = new Memento();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function setup(host = detectHost("linux", "x64", () => "2.39")) {
    const n = net();
    const registry = new RegistryStore({ dir: join(root, "registry"), url: () => REGISTRY_URL, fetch: n.fn });
    await registry.revalidate("force");
    const installer = new AgentInstaller({ agentsDir: join(root, "agents"), state, registry, host });
    const icons = new IconStore({ dir: join(root, "icons"), fetch: n.fn, debounceMs: 0 });
    let custom = [{ name: "Mine", command: "my-agent" }];
    const catalog = new AgentCatalog({ registry, installer, icons, host, customAgents: () => custom, toIconUri: (p) => `uri:${p}` });
    return { n, registry, installer, icons, catalog, setCustom: (c: typeof custom) => (custom = c) };
  }

  it("caches descriptors until a source changes, and building them fetches no icons", async () => {
    const { n, installer, catalog, setCustom } = await setup();
    const first = catalog.descriptors();
    expect(catalog.descriptors()).toBe(first);
    expect(n.urls()).toEqual([REGISTRY_URL]);

    await state.update(INSTALLED_KEY, [{ id: "npm-agent", name: "Npm Agent", version: "0.36.0", kind: "npx", command: "npx", args: [], installedAt: 0 }]);
    await installer.uninstall("nothing-installed");
    expect(catalog.descriptors()).toBe(first);
    await installer.acceptLaunch("npm-agent", "token");
    const second = catalog.descriptors();
    expect(second).not.toBe(first);
    expect(second.find((d) => d.id === "npm-agent")).toMatchObject({ installedVersion: "0.36.0", updateAvailable: true });

    setCustom([]);
    catalog.invalidate();
    expect(catalog.descriptors().some((d) => d.source === "custom")).toBe(false);
  });

  it("describes versions, availability, checksums and compatibility ids", async () => {
    const dupDir = join(root, "agents", "dup-v2-3.0.0");
    await state.update(INSTALLED_KEY, [
      { id: "native-bin", name: "Native Bin", version: "1.3.9", kind: "binary", command: "/x", args: [], installedAt: 0, verified: false },
      { id: "dup-v2", name: "Dup (legacy ID)", version: "3.0.0", kind: "binary", installDir: dupDir, command: join(dupDir, "dup"), args: [], installedAt: 0 },
    ]);
    const { catalog, installer } = await setup(detectHost("linux", "x64", () => undefined));
    const ds = catalog.descriptors();
    const d = (id: string) => ds.find((x) => x.id === id);

    expect(d("native-bin")).toMatchObject({ installed: true, version: "1.4.0", installedVersion: "1.3.9", updateAvailable: true, verified: false, licenseUrl: "https://example.com/native-bin/LICENSE" });
    expect(d("x64-only")).toMatchObject({ installed: false, unavailableReason: "No build for linux-x86_64-musl" });
    expect(d("glibc-only")).toMatchObject({ installKind: "npx", requires: "node" });
    expect(d("custom:Mine")).toMatchObject({ source: "custom", installed: true });

    // The installed compatibility id moves to its canonical id; the copy is hidden.
    await new Promise((r) => setTimeout(r, 0));
    const after = catalog.descriptors();
    expect(after.some((x) => x.id === "dup-v2")).toBe(false);
    expect(after.find((x) => x.id === "dup")).toMatchObject({ installed: true });
    // Threads saved under the compatibility id still launch.
    expect((await installer.launch("dup-v2")).spec).toMatchObject({ agentId: "dup", command: join(dupDir, "dup") });
  });

  it("fetches icons only for the agents a view shows", async () => {
    const { n, catalog, icons } = await setup();
    catalog.showIcons(["native-bin"]);
    await icons.whenIdle();
    expect(n.urls()).toEqual([REGISTRY_URL, "https://example.com/icons/native-bin.svg"]);
  });
});

describe("ProfileCache", () => {
  const profile = (checkedAt: number): AgentProfile => ({
    protocol: 2,
    caps: { image: true, audio: false, embeddedContext: true, mcpStdio: true, mcpHttp: true, additionalDirectories: false, delete: false, title: true, authStatus: false, list: true, resume: true },
    authMethods: [],
    checkedAt,
  });

  it("persists profiles per agent version and ages out the oldest", async () => {
    const state = new Memento();
    const cache = new ProfileCache(state, 2);
    await cache.set("a@1.0.0", profile(1));
    await cache.set("a@1.1.0", profile(2));
    await cache.set("b@2.0.0", profile(3));
    const reloaded = new ProfileCache(state, 2);
    expect(reloaded.get("a@1.0.0")).toBeUndefined();
    expect(reloaded.get("b@2.0.0")?.protocol).toBe(2);
    await reloaded.delete("b@2.0.0");
    expect(reloaded.get("b@2.0.0")).toBeUndefined();
  });
});

describe("AgentService", () => {
  it("does no I/O until the picker opens, then checks the registry once and fetches only shown icons", async () => {
    const root = mkdtempSync(join(tmpdir(), "sw-service-"));
    try {
      const storageDir = join(root, "storage");
      const n = net();
      const svc = new AgentService({
        storageDir,
        state: new Memento(),
        registryUrl: () => REGISTRY_URL,
        customAgents: () => [],
        autoUpdate: () => false,
        toIconUri: (p) => p,
        fetch: n.fn,
      });
      expect(n.calls).toHaveLength(0);
      expect(existsSync(storageDir)).toBe(false);

      await svc.pickerOpened([]);
      await svc.pickerOpened([]);
      await svc.viewShown();
      expect(n.urls()).toEqual([REGISTRY_URL]);
      expect(svc.descriptors().length).toBeGreaterThan(5);
      await svc.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes the 0.1.x catalog cache and icons when a view first shows, and keeps current icons", async () => {
    const root = mkdtempSync(join(tmpdir(), "sw-service-"));
    try {
      const storageDir = join(root, "storage");
      mkdirSync(join(storageDir, "icons"), { recursive: true });
      for (const f of ["registry-cache.json", "icons/claude-code.svg", "icons/codex-0123456789ab.svg", "icons/index.json"]) {
        writeFileSync(join(storageDir, f), "{}");
      }
      const svc = new AgentService({
        storageDir,
        state: new Memento(),
        registryUrl: () => REGISTRY_URL,
        customAgents: () => [],
        autoUpdate: () => false,
        toIconUri: (p) => p,
        fetch: net().fn,
      });
      await svc.viewShown();
      await vi.waitFor(() => expect(existsSync(join(storageDir, "icons/claude-code.svg"))).toBe(false));
      expect(existsSync(join(storageDir, "registry-cache.json"))).toBe(false);
      expect(existsSync(join(storageDir, "icons/codex-0123456789ab.svg"))).toBe(true);
      expect(existsSync(join(storageDir, "icons/index.json"))).toBe(true);
      await svc.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
