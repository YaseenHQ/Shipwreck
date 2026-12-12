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
      format: "iife",
      platform: "browser",
      target: "es2020",
      sourcemap: production ? "external" : "linked",
      minify: production,
      logLevel: "info",
    },
  };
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
  fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });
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

module.exports = { configs };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
