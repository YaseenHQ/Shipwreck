const esbuild = require("esbuild");
const path = require("path");
const fs = require("fs");

/**
 * The three bundles. Exported so the bench and the build smoke test measure
 * exactly what ships.
 *
 * Production builds are minified with external source maps (written next to
 * the bundle without a sourceMappingURL comment; the VSIX allow-list in
 * package.json keeps them out). Development builds (`npm run build:dev`,
 * used by F5) are not minified and link their maps.
 * @param {{ production: boolean }} o
 * @returns {{ extension: import('esbuild').BuildOptions, bridge: import('esbuild').BuildOptions, webview: import('esbuild').BuildOptions }}
 */
function configs({ production }) {
  return {
    extension: {
      entryPoints: ["src/extension.ts"],
      bundle: true,
      outfile: "dist/extension.js",
      external: ["vscode"],
      plugins: [acpChunk],
      format: "cjs",
      platform: "node",
      target: "node20",
      sourcemap: production ? "external" : "linked",
      minify: production,
      logLevel: "info",
    },
    // The ACP layer (the SDK and both schema versions): loaded when the first agent starts.
    acp: {
      entryPoints: ["src/acp/launcher.ts"],
      bundle: true,
      outfile: "dist/acp.js",
      format: "cjs",
      platform: "node",
      target: "node20",
      sourcemap: production ? "external" : "linked",
      minify: production,
      logLevel: "info",
    },
    bridge: {
      entryPoints: ["src/ideBridge.ts"],
      bundle: true,
      outfile: "dist/ideBridge.js",
      format: "cjs",
      platform: "node",
      target: "node20",
      sourcemap: production ? "external" : "linked",
      minify: production,
      logLevel: "info",
    },
    webview: {
      entryPoints: ["webview/main.tsx", "webview/styles.css"],
      bundle: true,
      outdir: "dist",
      outExtension: { ".js": ".webview.js" },
      // An ES module page: lazy() imports (model picker, diffs, cards) load as chunks on first use.
      format: "esm",
      splitting: true,
      chunkNames: "webview-[hash]",
      platform: "browser",
      target: "es2020",
      sourcemap: production ? "external" : "linked",
      minify: production,
      logLevel: "info",
    },
  };
}

/**
 * `await import("../acp/launcher.js")` in the host stays a real import of
 * dist/acp.js, so activation does not load the ACP SDK. Static imports of the
 * launcher (tests) are untouched.
 */
const acpChunk = {
  name: "shipwreck-acp-chunk",
  setup(build) {
    build.onResolve({ filter: /^\.\.\/acp\/launcher(\.js)?$/ }, (args) =>
      args.kind === "dynamic-import" ? { path: "./acp.js", external: true } : undefined,
    );
  },
};

/**
 * Files that ship next to dist/extension.js as they are: the watchdog that
 * agents load with --require. The Windows launcher exe is compiled into
 * dist/ by native/launch/build.js (run by `npm run package`).
 * @param {string} outDir
 */
function copyAssets(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, "native", "watchdog", "agentWatchdog.cjs"), path.join(outDir, "agentWatchdog.cjs"));
}

/* Writes each build's metafile to dist/meta/<name>.json for size checks. */
const writeMeta = (name) => ({
  name: "shipwreck-metafile",
  setup(build) {
    build.onEnd((result) => {
      if (!result.metafile) return;
      fs.mkdirSync(path.join(__dirname, "dist", "meta"), { recursive: true });
      fs.writeFileSync(path.join(__dirname, "dist", "meta", `${name}.json`), JSON.stringify(result.metafile));
    });
  },
});

async function main() {
  const production = process.argv.includes("--production");
  const watch = process.argv.includes("--watch");
  const dist = path.join(__dirname, "dist");
  copyAssets(dist);
  // Chunk names carry a content hash: drop the previous build's, or they ship too.
  for (const f of fs.readdirSync(dist)) if (/^webview-.*\.webview\.js(\.map)?$/.test(f)) fs.rmSync(path.join(dist, f));
  const contexts = await Promise.all(
    Object.entries(configs({ production })).map(([name, c]) =>
      esbuild.context({ ...c, metafile: true, plugins: [...(c.plugins ?? []), writeMeta(name)] }),
    ),
  );
  if (watch) {
    await Promise.all(contexts.map((c) => c.watch()));
    console.log("watching…");
  } else {
    await Promise.all(contexts.map((c) => c.rebuild()));
    await Promise.all(contexts.map((c) => c.dispose()));
  }
}

module.exports = { configs, copyAssets };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
