import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as esbuild from "esbuild";

const require = createRequire(`${process.cwd()}/`);
const { configs } = require("./esbuild.js") as { configs: (o: { production: boolean }) => { webview: esbuild.BuildOptions } };

describe("webview bundle", () => {
  it("loads at most 350 KB up front once split; highlighting and the side views load on demand", async () => {
    const r = await esbuild.build({
      ...configs({ production: true }).webview,
      entryPoints: ["webview/main.tsx"],
      // The shipped config is still iife; this is the split build the webview is ready for.
      format: "esm",
      splitting: true,
      outdir: "dist-split-check",
      sourcemap: false,
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    const outputs = Object.values(r.metafile.outputs);
    const entry = outputs.find((o) => o.entryPoint === "webview/main.tsx")!;
    // What the entry imports statically is loaded with it.
    const eager = entry.bytes + entry.imports.filter((i) => i.kind === "import-statement").reduce((n, i) => n + r.metafile.outputs[i.path].bytes, 0);
    expect(eager).toBeLessThanOrEqual(350 * 1024);

    const lazy = entry.imports.filter((i) => i.kind === "dynamic-import").map((i) => r.metafile.outputs[i.path]);
    const lazyInputs = lazy.flatMap((o) => Object.keys(o.inputs));
    expect(lazyInputs.some((i) => i.includes("highlight.js"))).toBe(true);
    expect(lazyInputs).toEqual(expect.arrayContaining(["webview/components/Catalog.tsx", "webview/components/Threads.tsx"]));
    expect(Object.keys(entry.inputs).some((i) => i.includes("@phosphor-icons"))).toBe(false);
  }, 60_000);
});
