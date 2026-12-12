const esbuild = require("esbuild");
const path = require("path");
const fs = require("fs");

/**
 * The three bundles. Exported so the bench and the build smoke test measure
 * exactly what ships.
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
      target: "node18",
      sourcemap: !production,
      minify: production,
      logLevel: "info",
    },
    bridge: {
      entryPoints: ["src/ideBridge.ts"],
      bundle: true,
      outfile: "dist/ideBridge.js",
      format: "cjs",
      platform: "node",
      target: "node18",
      sourcemap: false,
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
      sourcemap: !production,
      minify: production,
      logLevel: "info",
    },
  };
}

async function main() {
  const production = process.argv.includes("--production");
  const watch = process.argv.includes("--watch");
  fs.mkdirSync(path.join(__dirname, "dist"), { recursive: true });
  const c = configs({ production });
  const ext = await esbuild.context(c.extension);
  const bridge = await esbuild.context(c.bridge);
  const web = await esbuild.context(c.webview);
  if (watch) {
    await Promise.all([ext.watch(), bridge.watch(), web.watch()]);
    console.log("watching…");
  } else {
    await Promise.all([ext.rebuild(), bridge.rebuild(), web.rebuild()]);
    await ext.dispose();
    await bridge.dispose();
    await web.dispose();
  }
}

module.exports = { configs };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
