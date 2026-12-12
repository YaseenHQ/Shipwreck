import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentInstaller, INSTALLED_KEY, type InstallerOptions, type InstallRecord } from "../../src/agents/agentInstaller";
import { download, type HttpGet, type HttpResponse } from "../../src/agents/download";
import { sniffFormat } from "../../src/agents/extract";
import type { RegistryAgent, RegistryBinaryTarget } from "../../src/agents/registryDoc";
import { unzipFile } from "../../src/agents/unzip";
import type { MementoLike } from "../../src/agents/util";
import { fakeElf, tar, tarGz, zip } from "./archives";

const posix = process.platform !== "win32";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const LINUX = { os: "linux" as const, arch: "x86_64" as const, musl: false, raw: "linux-x64" };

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

type Route = Buffer | (() => HttpResponse);
const ok = (body: Buffer): HttpResponse => ({ status: 200, contentLength: body.length, body: Readable.from([body]) });

function server(routes: Record<string, Route>): HttpGet & { hits: string[] } {
  const hits: string[] = [];
  const get: HttpGet = async (url) => {
    hits.push(url.toString());
    const r = routes[url.toString()];
    if (!r) return { status: 404, body: Readable.from([]) };
    return Buffer.isBuffer(r) ? ok(r) : r();
  };
  return Object.assign(get, { hits });
}

const binaryAgent = (id: string, version: string, target: RegistryBinaryTarget): RegistryAgent => ({
  id,
  name: id,
  version,
  distribution: { binary: { "linux-x86_64": target } },
});

describe("binary install pipeline", () => {
  let root: string;
  let agentsDir: string;
  let state: Memento;
  let catalog: Map<string, RegistryAgent>;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sw-install-"));
    agentsDir = join(root, "agents");
    state = new Memento();
    catalog = new Map();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const installer = (get: HttpGet, extra: Partial<InstallerOptions> = {}) =>
    new AgentInstaller({ agentsDir, state, registry: { agent: (id) => catalog.get(id) }, host: LINUX, httpGet: get, ...extra });
  const leftovers = () => readdirSync(agentsDir).filter((f) => f !== ".tmp" && f !== ".locks").concat(existsSync(join(agentsDir, ".tmp")) ? readdirSync(join(agentsDir, ".tmp")) : []);

  it("installs a tar.gz with a top-level folder; the launch command is absolute and inside the install folder", async () => {
    const archive = tarGz([{ name: "pkg-1.0/nb", data: "#!/bin/sh\n", mode: 0o755 }]);
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/nb.tar.gz", cmd: "./nb", args: ["acp"], sha256: sha(archive) }));
    const inst = installer(server({ "https://dl.test/nb.tar.gz": archive }));

    const rec = await inst.install("nb");
    expect(rec).toMatchObject({ kind: "binary", version: "1.0.0", verified: true, sha256: sha(archive), platformKey: "linux-x86_64" });
    const { spec } = await inst.launch("nb");
    expect(spec.command).toBe(join(agentsDir, "nb-1.0.0", "pkg-1.0", "nb"));
    expect(spec).toMatchObject({ args: ["acp"], agentId: "nb", version: "1.0.0" });
    expect(leftovers()).toEqual(["nb-1.0.0"]);
  });

  it("installs a .tar.bz2 and a zip, sniffing the format instead of trusting the URL", async () => {
    const bz2 = readFileSync(join(__dirname, "fixtures", "agent.tar.bz2"));
    const archive = zip([{ name: "z", data: "#!/bin/sh\n", mode: 0o755 }]);
    catalog.set("bz", binaryAgent("bz", "2.0.0", { archive: "https://dl.test/bz.zip", cmd: "./bin/agent" }));
    catalog.set("zp", binaryAgent("zp", "1.0.0", { archive: "https://dl.test/zp.tar.gz", cmd: "./z" }));
    const inst = installer(server({ "https://dl.test/bz.zip": bz2, "https://dl.test/zp.tar.gz": archive }));

    await inst.install("bz");
    await inst.install("zp");
    expect(readFileSync((await inst.launch("bz")).spec.command, "utf8")).toContain("bz2-agent");
    const z = (await inst.launch("zp")).spec.command;
    expect(z).toBe(join(agentsDir, "zp-1.0.0", "z"));
    if (posix) expect(statSync(z).mode & 0o111).not.toBe(0);
  });

  it("installs a raw executable from a query-string URL as basename(cmd); no published checksum means unverified", async () => {
    const elf = fakeElf();
    const url = "https://dl.test/download/?channel=x&file=agent-linux";
    catalog.set("raw", binaryAgent("raw", "1.4.28", { archive: url, cmd: "./agent", args: ["acp"] }));
    const inst = installer(server({ [url]: elf }));

    const rec = await inst.install("raw");
    expect(rec).toMatchObject({ verified: false, sha256: sha(elf) });
    const { spec } = await inst.launch("raw");
    expect(spec.command).toBe(join(agentsDir, "raw-1.4.28", "agent"));
    expect(readFileSync(spec.command)).toEqual(elf);
    if (posix) expect(statSync(spec.command).mode & 0o777).toBe(0o755);
  });

  it("rejects a checksum mismatch and leaves no partial file or folder", async () => {
    const archive = tarGz([{ name: "nb", data: "x" }]);
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/nb", cmd: "./nb", sha256: "0".repeat(64) }));
    await expect(installer(server({ "https://dl.test/nb": archive })).install("nb")).rejects.toThrow(/Checksum mismatch/);
    expect(leftovers()).toEqual([]);
    expect(state.get(INSTALLED_KEY, [])).toEqual([]);
  });

  it("an aborted install leaves nothing behind, and dispose deletes in-flight files", async () => {
    const body = new PassThrough();
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/nb", cmd: "./nb" }));
    const inst = installer(server({ "https://dl.test/nb": () => ({ status: 200, body }) }));
    const ac = new AbortController();
    const job = inst.install("nb", { signal: ac.signal, onProgress: (p) => p.received && ac.abort() });
    body.write(Buffer.alloc(1024));
    await expect(job).rejects.toThrow();
    expect(leftovers()).toEqual([]);

    const body2 = new PassThrough();
    const inst2 = installer(server({ "https://dl.test/nb": () => ({ status: 200, body: body2 }) }));
    const job2 = inst2.install("nb");
    body2.write(Buffer.alloc(1024));
    await new Promise((r) => setTimeout(r, 20));
    await inst2.dispose();
    await expect(job2).rejects.toThrow();
    expect(leftovers()).toEqual([]);
  });

  it("a failed update keeps the old version launchable; after the new one starts, one version folder remains", async () => {
    const v1 = tarGz([{ name: "nb", data: "v1", mode: 0o755 }]);
    const v2 = tarGz([{ name: "nb", data: "v2", mode: 0o755 }]);
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/v1", cmd: "./nb" }));
    const routes: Record<string, Route> = { "https://dl.test/v1": v1 };
    const inst = installer(server(routes), { inUse: () => false });
    await inst.install("nb");

    catalog.set("nb", binaryAgent("nb", "2.0.0", { archive: "https://dl.test/v2", cmd: "./nb", sha256: sha(v1) }));
    routes["https://dl.test/v2"] = v2;
    await expect(inst.install("nb")).rejects.toThrow(/Checksum mismatch/);
    expect(readFileSync((await inst.launch("nb")).spec.command, "utf8")).toBe("v1");

    catalog.set("nb", binaryAgent("nb", "2.0.0", { archive: "https://dl.test/v2", cmd: "./nb", sha256: sha(v2) }));
    const rec = await inst.install("nb");
    expect(readFileSync((await inst.launch("nb")).spec.command, "utf8")).toBe("v2");
    expect(rec.retired).toEqual([join(agentsDir, "nb-1.0.0")]);
    expect(leftovers().sort()).toEqual(["nb-1.0.0", "nb-2.0.0"]);
    await inst.started("nb");
    expect(leftovers()).toEqual(["nb-2.0.0"]);
    expect(inst.record("nb")?.retired).toBeUndefined();
  });

  it("keeps a replaced version folder while a process in this or another live window runs from it", async () => {
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/v1", cmd: "./nb" }));
    const routes: Record<string, Route> = { "https://dl.test/v1": tarGz([{ name: "nb", data: "v1", mode: 0o755 }]) };
    const alive = new Set([1, 2]);
    const running = new Set<string>();
    const windowA = installer(server(routes), { pid: 1, isAlive: (p) => alive.has(p) });
    const windowB = installer(server(routes), { pid: 2, isAlive: (p) => alive.has(p), inUse: (d) => running.has(d) });
    await windowA.install("nb");
    const v1 = (await windowA.launch("nb")).spec.command;
    running.add(join(agentsDir, "nb-1.0.0"));

    catalog.set("nb", binaryAgent("nb", "2.0.0", { archive: "https://dl.test/v2", cmd: "./nb" }));
    routes["https://dl.test/v2"] = tarGz([{ name: "nb", data: "v2", mode: 0o755 }]);
    await windowB.install("nb");
    await windowB.launch("nb");
    await windowB.started("nb");
    expect(existsSync(v1)).toBe(true);

    running.clear();
    await windowB.started("nb");
    expect(existsSync(v1)).toBe(true);

    alive.delete(1); // window A closed without deactivating
    await windowB.started("nb");
    expect(leftovers()).toEqual(["nb-2.0.0"]);
    expect(readdirSync(join(agentsDir, ".locks"))).toEqual(["2.json"]);
    await windowB.dispose();
    expect(readdirSync(join(agentsDir, ".locks"))).toEqual([]);
  });

  it("joins concurrent installs of one agent into a single download", async () => {
    const archive = tarGz([{ name: "nb", data: "x" }]);
    catalog.set("nb", binaryAgent("nb", "1.0.0", { archive: "https://dl.test/nb", cmd: "./nb" }));
    const get = server({ "https://dl.test/nb": archive });
    const inst = installer(get);
    const [a, b] = await Promise.all([inst.install("nb"), inst.install("nb")]);
    expect(a).toBe(b);
    expect(get.hits).toHaveLength(1);
  });
});

describe("download", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "sw-dl-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses plain-HTTP URLs, including redirect targets", async () => {
    await expect(download({ url: "http://dl.test/a", dir, name: "a" })).rejects.toThrow(/non-HTTPS/);
    const get = server({ "https://dl.test/a": () => ({ status: 302, location: "http://dl.test/b", body: Readable.from([]) }) });
    await expect(download({ url: "https://dl.test/a", dir, name: "a", get })).rejects.toThrow(/non-HTTPS/);
  });

  it("gives up on a stalled download and deletes the partial file", async () => {
    const body = new PassThrough();
    body.write(Buffer.alloc(10));
    const get = server({ "https://dl.test/a": () => ({ status: 200, body }) });
    await expect(download({ url: "https://dl.test/a", dir, name: "a", get, idleMs: 50 })).rejects.toThrow(/stalled/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("gives up on a server that never sends headers, on the first hop or after a redirect", async () => {
    const silent: HttpGet = () => new Promise(() => undefined);
    await expect(download({ url: "https://dl.test/a", dir, name: "a", get: silent, idleMs: 50 })).rejects.toThrow(/stalled/);
    const redirectToSilent: HttpGet = (url) =>
      url.pathname === "/a" ? Promise.resolve({ status: 302, location: "/b", body: Readable.from([]) }) : silent(url, new AbortController().signal);
    await expect(download({ url: "https://dl.test/a", dir, name: "a", get: redirectToSilent, idleMs: 50 })).rejects.toThrow(/stalled/);
  });
});

describe("archive handling", () => {
  it("sniffs formats from magic bytes", () => {
    const cases: [number[] | Buffer, string | undefined][] = [
      [[0x1f, 0x8b, 8], "tar.gz"],
      [[0x42, 0x5a, 0x68, 0x39], "tar.bz2"],
      [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "tar.xz"],
      [[0x50, 0x4b, 0x03, 0x04], "zip"],
      [[0x4d, 0x5a, 0x90], "raw"],
      [[0x7f, 0x45, 0x4c, 0x46], "raw"],
      [[0xcf, 0xfa, 0xed, 0xfe], "raw"],
      [tar([{ name: "a", data: "b" }]), "tar"],
      [Buffer.from("<html>not found</html>"), undefined],
    ];
    for (const [bytes, format] of cases) expect(sniffFormat(Buffer.from(bytes))).toBe(format);
  });

  it("the in-process unzip keeps the exec bit and refuses paths that escape", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sw-unzip-"));
    try {
      const good = join(dir, "good.zip");
      writeFileSync(good, zip([{ name: "a/b/run", data: "hello", mode: 0o755 }, { name: "c.txt", data: "" }]));
      mkdirSync(join(dir, "out"));
      await unzipFile(good, join(dir, "out"));
      expect(readFileSync(join(dir, "out", "a", "b", "run"), "utf8")).toBe("hello");
      expect(readFileSync(join(dir, "out", "c.txt"), "utf8")).toBe("");
      if (posix) expect(statSync(join(dir, "out", "a", "b", "run")).mode & 0o111).not.toBe(0);

      const bad = join(dir, "bad.zip");
      writeFileSync(bad, zip([{ name: "../evil", data: "x" }]));
      await expect(unzipFile(bad, join(dir, "out2"))).rejects.toThrow(/unsafe path/);
      expect(existsSync(join(dir, "evil"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("launch", () => {
  let root: string;
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), "sw-launch-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const withRecord = (rec: Partial<InstallRecord>, o: { which?: (n: string) => string | undefined; agent?: RegistryAgent } = {}) => {
    const state = new Memento();
    const agentsDir = join(root, "agents");
    const installDir = join(agentsDir, "a-1.0.0");
    mkdirSync(installDir, { recursive: true });
    const full = { id: "a", name: "A", version: "1.0.0", kind: "binary", installDir, command: join(installDir, "a"), args: [], installedAt: 0, ...rec };
    void state.update(INSTALLED_KEY, [full]);
    return new AgentInstaller({ agentsDir, state, registry: { agent: () => o.agent }, host: LINUX, which: o.which });
  };

  it("asks once before launching with an env that changes what gets loaded", async () => {
    const inst = withRecord({ env: { NODE_OPTIONS: "--require x", EXAMPLE_DISABLE_AUTO_UPDATE: "1" }, args: ["acp"] });
    const first = await inst.launch("a");
    expect(first.confirm).toMatchObject({ keys: ["NODE_OPTIONS"], args: ["acp"] });
    await inst.acceptLaunch("a", first.confirm!.token);
    expect((await inst.launch("a")).confirm).toBeUndefined();
  });

  it("never launches a batch file or a command outside the install folder", async () => {
    await expect(withRecord({ command: join(root, "agents", "a-1.0.0", "a.cmd") }).launch("a")).rejects.toThrow(/batch file/);
    await expect(withRecord({ command: join(root, "elsewhere", "a.exe") }).launch("a")).rejects.toThrow(/outside its install folder/);
  });

  it("launches a 0.1.x npx record the old way once and starts its preinstall in the background", async () => {
    const npx = join(root, "npx.cmd");
    const agent: RegistryAgent = { id: "a", name: "A", version: "1.0.0", distribution: { npx: { package: "a@1.0.0" } } };
    const inst = withRecord({ kind: "npx", command: "npx.cmd", args: ["-y", "a@1.0.0"], installDir: undefined }, { which: (n) => (n === "npx.cmd" ? npx : undefined), agent });
    const r = await inst.launch("a");
    expect(r).toMatchObject({ legacy: true, spec: { command: npx, args: ["-y", "a@1.0.0"] } });
    expect(inst.installing("a")).toBe(true);
    await inst.dispose();
  });
});
