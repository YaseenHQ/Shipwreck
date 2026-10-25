import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
const norm = (p: string) => (caseInsensitive ? path.resolve(p).toLowerCase() : path.resolve(p));

const relativeBelow = (parent: string, child: string): string | undefined => {
  const rel = path.relative(norm(parent), norm(child));
  return !rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`) ? undefined : rel;
};

export function isInside(parent: string, child: string): boolean {
  return relativeBelow(parent, child) !== undefined;
}

export function isDirectChild(parent: string, child: string): boolean {
  const rel = relativeBelow(parent, child);
  return rel !== undefined && !/[\\/]/.test(rel);
}

export function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

function realPathViaNearestAncestor(p: string): string | undefined {
  const rest: string[] = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest.reverse());
    } catch {
      try {
        if (fs.lstatSync(cur, { throwIfNoEntry: false })) return undefined;
      } catch {
        return undefined;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return undefined;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function inWorkspace(p: string): boolean {
  const roots = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  // The lexical check first keeps outside paths, such as UNC shares, from touching the file system.
  if (!roots.some((r) => isInside(r, p))) return false;
  const real = realPathViaNearestAncestor(p);
  if (!real) return false;
  return roots.some((r) => {
    const root = realPathViaNearestAncestor(r);
    return !!root && isInside(root, real);
  });
}
