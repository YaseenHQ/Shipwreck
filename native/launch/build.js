#!/usr/bin/env node
/*
 * Builds shipwreck-launch.exe for win32-x64 and win32-arm64 into dist/.
 *
 *   node native/launch/build.js            both architectures (skips one whose toolset is missing)
 *   node native/launch/build.js x64        one architecture
 *   node native/launch/build.js --out DIR  another output folder
 *
 * On Windows it uses MSVC (found through vswhere). Elsewhere, or when MSVC is
 * missing, it cross-compiles with `zig cc` or a mingw-w64 gcc if one is on
 * PATH. Signing and packaging are done by the release workflow.
 */
"use strict";
const cp = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..", "..");
const src = path.join(__dirname, "launch.c");
const argv = process.argv.slice(2);
const outIdx = argv.indexOf("--out");
const outDir = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(root, "dist");
const archs = argv.filter((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1));
const targets = archs.length ? archs : ["x64", "arm64"];

/** Whether `cmd` runs; zig answers `zig version`, compilers `--version`. */
const has = (cmd, args = ["--version"]) => cp.spawnSync(cmd, args, { stdio: "ignore", shell: false }).status === 0;

function vcvarsall() {
  if (process.platform !== "win32") return undefined;
  const pf = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const vswhere = path.join(pf, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!fs.existsSync(vswhere)) return undefined;
  const r = cp.spawnSync(vswhere, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"], {
    encoding: "utf8",
  });
  const dir = r.stdout.trim().split(/\r?\n/)[0];
  const bat = dir && path.join(dir, "VC", "Auxiliary", "Build", "vcvarsall.bat");
  return bat && fs.existsSync(bat) ? bat : undefined;
}

function buildMsvc(bat, arch, out) {
  const host = process.arch === "arm64" ? "arm64" : "x64";
  const spec = host === arch ? arch : `${host}_${arch}`;
  const obj = path.join(outDir, `launch-${arch}.obj`);
  const cmd = `call "${bat}" ${spec} >nul && cl /nologo /O1 /MT /W4 /WX /GS /DUNICODE /D_UNICODE "${src}" /Fo"${obj}" /Fe"${out}" /link /SUBSYSTEM:CONSOLE /DYNAMICBASE /NXCOMPAT`;
  const r = cp.spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${cmd}"`], { stdio: "inherit", windowsVerbatimArguments: true });
  fs.rmSync(obj, { force: true });
  return r.status === 0;
}

function buildCross(arch, out) {
  const triple = arch === "arm64" ? "aarch64-windows-gnu" : "x86_64-windows-gnu";
  if (has("zig", ["version"])) {
    return cp.spawnSync("zig", ["cc", "-target", triple, "-O2", "-municode", "-o", out, src], { stdio: "inherit" }).status === 0;
  }
  const gcc = arch === "arm64" ? "aarch64-w64-mingw32-gcc" : "x86_64-w64-mingw32-gcc";
  if (has(gcc)) return cp.spawnSync(gcc, ["-O2", "-municode", "-static", "-o", out, src], { stdio: "inherit" }).status === 0;
  return false;
}

fs.mkdirSync(outDir, { recursive: true });
const bat = vcvarsall();
let built = 0;
for (const arch of targets) {
  const out = path.join(outDir, `shipwreck-launch-${arch}.exe`);
  const ok = (bat && buildMsvc(bat, arch, out)) || buildCross(arch, out);
  if (ok) {
    built++;
    console.log(`built ${path.relative(root, out)}`);
  } else {
    console.warn(`skipped ${arch}: no working MSVC ${arch} toolset, zig or mingw-w64`);
  }
}
process.exit(built ? 0 : 1);
