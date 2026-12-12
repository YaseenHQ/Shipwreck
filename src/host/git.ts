/**
 * The git executable for change tracking: the git extension's own path when
 * it is active, else the first `git` on PATH. Looked up once, on first use.
 */

import * as path from "node:path";
import * as vscode from "vscode";
import { which } from "../agents/util";

let found: Promise<string | undefined> | undefined;

export function findGit(): Promise<string | undefined> {
  return (found ??= (async () => {
    try {
      const ext = vscode.extensions.getExtension<{ getAPI(v: 1): { git?: { path?: string } } }>("vscode.git");
      const p = ext?.isActive ? ext.exports.getAPI(1).git?.path : undefined;
      if (p && path.isAbsolute(p)) return p;
    } catch {
      /* git extension disabled */
    }
    return which("git");
  })());
}
