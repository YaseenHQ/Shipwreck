import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(__dirname, "../..");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- esbuild.js is the CommonJS build script
const { configs, copyAssets } = require(join(root, "esbuild.js")) as {
  configs(o: { production: boolean }): Record<string, import("esbuild").BuildOptions>;
  copyAssets(outDir: string): void;
};

let tmp = "";
let vsce: typeof import("@vscode/vsce");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

beforeAll(async () => {
  // A packaging copy of the repo: the manifest, the shipped assets, fresh
  // production bundles, and decoys that must stay out of the VSIX.
  tmp = mkdtempSync(join(tmpdir(), "shipwreck-smoke-"));
  for (const f of ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    cpSync(join(root, f), join(tmp, f));
  }
  cpSync(join(root, "media"), join(tmp, "media"), { recursive: true });
  copyAssets(join(tmp, "dist"));
  // Stands in for the compiled Windows launcher.
  writeFileSync(join(tmp, "dist", "shipwreck-launch-x64.exe"), "MZ");
  for (const decoy of ["src/decoy.ts", "node_modules/decoy/index.js", "bench/baseline.json", "dist/meta/x.json", ".env"]) {
    mkdirSync(join(tmp, decoy, ".."), { recursive: true });
    writeFileSync(join(tmp, decoy), "{}");
  }
  // vsce is slow to load on a cold disk; load it while the bundles build.
  const loading = import("@vscode/vsce").then((m) => (vsce = m));
  await Promise.all([
    loading,
    ...Object.values(configs({ production: true })).map((c) =>
      build({
        ...c,
        absWorkingDir: root,
        logLevel: "error",
        ...(c.outfile ? { outfile: join(tmp, "dist", basename(c.outfile)) } : {}),
        ...(c.outdir ? { outdir: join(tmp, "dist") } : {}),
      }),
    ),
  ]);
}, 60_000);

afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

describe("build smoke", () => {
  it("builds the host, the IDE bridge, the webview and the agent watchdog", () => {
    for (const f of ["extension.js", "ideBridge.js", "main.webview.js", "styles.css", "agentWatchdog.cjs"]) {
      expect(statSync(join(tmp, "dist", f)).size, f).toBeGreaterThan(0);
    }
    // Production maps are external: written, but not linked from the bundle.
    expect(existsSync(join(tmp, "dist", "extension.js.map"))).toBe(true);
  });

  it("packages exactly the allow-listed files", async () => {
    const files = (await vsce.listFiles({ cwd: tmp, packageManager: vsce.PackageManager.None })).map((f) => f.replace(/\\/g, "/")).sort();
    const shipped = walk(tmp)
      .map((p) => relative(tmp, p).replace(/\\/g, "/"))
      .filter(
        (f) =>
          /^dist\/[^/]+\.(js|cjs|css)$/.test(f) ||
          /^dist\/shipwreck-launch-[a-z0-9]+\.exe$/.test(f) ||
          f.startsWith("media/icons/") ||
          ["media/brand/icon-128.png", "media/brand/shipwreck.svg"].includes(f) ||
          ["package.json", "README.md", "CHANGELOG.md", "LICENSE", "THIRD_PARTY_NOTICES.md"].includes(f),
      )
      .sort();
    expect(files).toEqual(shipped);
  });
});
