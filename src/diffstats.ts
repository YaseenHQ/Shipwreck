import { diffLines, structuredPatch } from "diff";

export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
};

export function diffHunks(
  oldText: string | null | undefined,
  newText: string,
): DiffHunk[] {
  try {
    const patch = structuredPatch("a", "b", oldText ?? "", newText, "", "", {
      context: 3,
    });
    return patch.hunks.map((h) => ({
      ...h,
      lines: h.lines.filter((l) => !l.startsWith("\\")),
    }));
  } catch {
    return [];
  }
}

export function diffStats(hunks: DiffHunk[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const h of hunks)
    for (const l of h.lines) {
      if (l.startsWith("+")) add++;
      else if (l.startsWith("-")) del++;
    }
  return { add, del };
}

export interface LineStats {
  add: number;
  del: number;
}

/** Larger inputs are counted by whole lines instead of diffed, to keep stats O(size). */
const MAX_DIFF_CHARS = 1 << 20;

/**
 * Added and deleted line counts between two texts, as `git diff --numstat`
 * reports them. Computed once per file version and cached by the caller.
 */
export function lineStats(oldText: string | null | undefined, newText: string | null | undefined): LineStats {
  const a = oldText ?? "";
  const b = newText ?? "";
  if (a === b) return { add: 0, del: 0 };
  if (!a) return { add: countLines(b), del: 0 };
  if (!b) return { add: 0, del: countLines(a) };
  if (a.length + b.length > MAX_DIFF_CHARS) return multisetStats(a, b);
  let add = 0;
  let del = 0;
  for (const c of diffLines(a, b)) {
    if (c.added) add += c.count ?? countLines(c.value);
    else if (c.removed) del += c.count ?? countLines(c.value);
  }
  return { add, del };
}

function countLines(s: string): number {
  if (!s) return 0;
  let n = 0;
  for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) n++;
  return s.endsWith("\n") ? n : n + 1;
}

/** Lines present in one side and not the other, ignoring order. */
function multisetStats(a: string, b: string): LineStats {
  const counts = new Map<string, number>();
  for (const l of a.split("\n")) counts.set(l, (counts.get(l) ?? 0) + 1);
  let add = 0;
  for (const l of b.split("\n")) {
    const c = counts.get(l);
    if (c) counts.set(l, c - 1);
    else add++;
  }
  let del = 0;
  for (const c of counts.values()) del += c;
  return { add, del };
}

/**
 * Per-file stats of a git-style patch. Paths come from the `diff --git` or
 * `+++`/`---` headers as written (v2 patch paths are absolute, no prefixes);
 * callers that know the paths from structured `changes` should prefer those.
 */
export function patchStats(patch: string): { total: LineStats; files: Map<string, LineStats> } {
  const files = new Map<string, LineStats>();
  const total = { add: 0, del: 0 };
  let current: LineStats | undefined;
  let oldPath = "";
  // Lines still expected in the current hunk, from its `@@ -a,b +c,d @@` header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) {
        newLeft--;
        if (current) current.add++;
        total.add++;
      } else if (line.startsWith("-")) {
        oldLeft--;
        if (current) current.del++;
        total.del++;
      } else if (!line.startsWith("\\")) {
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      current = undefined;
      oldPath = "";
    } else if (line.startsWith("--- ")) {
      oldPath = headerPath(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const p = headerPath(line.slice(4));
      const key = p === "/dev/null" ? oldPath : p;
      current = files.get(key) ?? { add: 0, del: 0 };
      files.set(key, current);
    } else if (line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      oldLeft = m ? Number(m[1] ?? 1) : 0;
      newLeft = m ? Number(m[2] ?? 1) : 0;
      if (!current) {
        current = { add: 0, del: 0 };
        files.set(oldPath || `#${files.size}`, current);
      }
    }
  }
  return { total, files };
}

function headerPath(raw: string): string {
  const p = raw.replace(/\t.*$/, "").trim();
  return p.startsWith('"') ? p.slice(1, -1) : p;
}
