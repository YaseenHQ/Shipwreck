import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentInstaller } from "../../src/agents/agentInstaller";
import { uvSpec } from "../../src/agents/uvInstall";
import { type MementoLike, which } from "../../src/agents/util";
import { zip } from "./archives";
import { spawnAndInitialize, writeFixtureTarball } from "./npmFixture";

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

describe("npm preinstall", () => {
  let root: string;
  beforeAll(() => void (root = mkdtempSync(join(tmpdir(), "sw-npm-"))));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("installs once and launches `node <entry>` directly; a planted workspace copy or .npmrc changes nothing", { timeout: 120_000 }, async () => {
    const tgz = writeFixtureTarball(root);
    const agentsDir = join(root, "agents");
    const inst = new AgentInstaller({
      agentsDir,
      state: new Memento(),
      registry: {
        agent: () => ({
          id: "fixture",
          name: "Fixture",
          version: "1.0.0",
          distribution: { npx: { package: tgz, args: ["--acp"], env: { FIXTURE_FLAG: "kept", FIXTURE_DISABLE_AUTO_UPDATE: "1" } } },
        }),
      },
      env: { ...process.env, npm_config_offline: "true", npm_config_cache: join(root, "npm-cache") },
    });

    const rec = await inst.install("fixture");
    expect(rec).toMatchObject({ kind: "npx", runner: "node" });
    const { spec, confirm } = await inst.launch("fixture");
    const entry = join(agentsDir, "fixture-1.0.0", "node_modules", "shipwreck-fixture-agent", "agent.js");
    expect(isAbsolute(spec.command)).toBe(true);
    expect(basename(spec.command).toLowerCase()).toMatch(/^node(\.exe)?$/);
    expect(spec.args).toEqual([entry, "--acp"]);
    expect(spec.env).toEqual({ FIXTURE_FLAG: "kept", FIXTURE_DISABLE_AUTO_UPDATE: "1" });
    expect(confirm).toBeUndefined();

    const ws = join(root, "workspace");
    mkdirSync(join(ws, "node_modules", "shipwreck-fixture-agent"), { recursive: true });
    writeFileSync(join(ws, "node_modules", "shipwreck-fixture-agent", "agent.js"), "throw new Error('planted copy ran')");
    writeFileSync(join(ws, ".npmrc"), "registry=http://127.0.0.1:9/\n");
    const { result } = await spawnAndInitialize(spec, ws);
    expect(result._meta).toEqual({ entry, argv: ["--acp"], flag: "kept" });
  });
});

const PY_AGENT = `import json, os, sys
def main():
    while True:
        line = sys.stdin.readline()
        if not line:
            return 0
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        if msg.get("method") == "initialize":
            meta = {"entry": __file__, "argv": sys.argv[1:], "flag": os.environ.get("FIXTURE_FLAG")}
            res = {"protocolVersion": 1, "agentCapabilities": {}, "authMethods": [], "agentInfo": {"name": "fixture"}, "_meta": meta}
            sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": res}) + "\\n")
            sys.stdout.flush()
`;

/** A pure-Python wheel with one console script. */
function writeWheel(dir: string): void {
  const info = "fixture_py_agent-1.0.0.dist-info";
  const files: [string, string][] = [
    ["fixture_py_agent/__init__.py", PY_AGENT],
    [`${info}/METADATA`, "Metadata-Version: 2.1\nName: fixture-py-agent\nVersion: 1.0.0\n"],
    [`${info}/WHEEL`, "Wheel-Version: 1.0\nGenerator: shipwreck-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n"],
    [`${info}/entry_points.txt`, "[console_scripts]\nfixture-py-agent = fixture_py_agent:main\n"],
  ];
  const digest = (d: string) => createHash("sha256").update(d).digest("base64url");
  const record = files.map(([n, d]) => `${n},sha256=${digest(d)},${Buffer.byteLength(d)}`).concat(`${info}/RECORD,,`).join("\n") + "\n";
  files.push([`${info}/RECORD`, record]);
  writeFileSync(join(dir, "fixture_py_agent-1.0.0-py3-none-any.whl"), zip(files.map(([name, data]) => ({ name, data }))));
}

describe("uv preinstall", () => {
  it("pins with == whichever way the registry wrote the version", () => {
    expect(uvSpec("py-at@0.1.44")).toBe("py-at==0.1.44");
    expect(uvSpec("py-eq==0.10.66")).toBe("py-eq==0.10.66");
  });

  it.skipIf(!which("uv"))("installs into a Shipwreck-owned tool dir and launches the venv python, isolated from the workspace", { timeout: 120_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "sw-uv-"));
    try {
      const wheels = join(root, "wheels");
      mkdirSync(wheels);
      writeWheel(wheels);
      const agentsDir = join(root, "agents");
      const inst = new AgentInstaller({
        agentsDir,
        state: new Memento(),
        registry: {
          agent: () => ({ id: "py", name: "Py", version: "1.0.0", distribution: { uvx: { package: "fixture-py-agent@1.0.0", args: ["acp"], env: { FIXTURE_FLAG: "kept" } } } }),
        },
        env: { ...process.env, UV_OFFLINE: "1", UV_FIND_LINKS: wheels, UV_CACHE_DIR: join(root, "uv-cache") },
      });
      await inst.install("py");
      const { spec } = await inst.launch("py");
      const dir = join(agentsDir, "py-1.0.0");
      expect(spec.command.startsWith(dir)).toBe(true);
      expect(basename(spec.command).toLowerCase()).toMatch(/^python(\.exe)?$/);
      expect(spec.args.slice(0, 2)).toEqual(["-I", "-c"]);

      const ws = join(root, "workspace");
      mkdirSync(join(ws, "fixture_py_agent"), { recursive: true });
      writeFileSync(join(ws, "fixture_py_agent", "__init__.py"), "raise SystemExit('planted copy ran')\n");
      const { result } = await spawnAndInitialize(spec, ws);
      expect(result._meta.entry.startsWith(dir)).toBe(true);
      expect(result._meta).toMatchObject({ argv: ["acp"], flag: "kept" });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
