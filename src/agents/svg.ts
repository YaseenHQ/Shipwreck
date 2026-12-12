/*
 * SVG icon hygiene.
 *
 * INVARIANT: agent icons are only ever rendered through `<img src>` or a CSS
 * `mask-image`, never inlined into the DOM. In those contexts the browser
 * runs no script and loads no external resource, so the sanitizer below is
 * defence in depth, not the security boundary. Code that inlines an agent
 * SVG breaks this invariant and needs a real DOM sanitizer first.
 */

/** Strip active content and external references from an SVG document; `undefined` when it is not SVG. */
export function sanitizeSvg(svg: string): string | undefined {
  if (!/<svg[\s>/]/i.test(svg)) return undefined;
  let s = svg;
  s = s.replace(/<!DOCTYPE[^[>]*(\[[\s\S]*?\])?\s*>/gi, "");
  s = s.replace(/<script\b[\s\S]*?(<\/script\s*>|\/>|$)/gi, "");
  s = s.replace(/<foreignObject\b[\s\S]*?(<\/foreignObject\s*>|\/>|$)/gi, "");
  s = s.replace(/[\s/]+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, " ");
  s = s.replace(/\b(?:xlink:)?href\s*=\s*(?:"(?!#)[^"]*"|'(?!#)[^']*'|(?!["'#])[^\s>]+)/gi, "");
  return s;
}

/** True when the SVG only paints with currentColor, none or absent colors, so it can be used as a mask. */
export function svgIsMono(svg: string): boolean {
  const ok = (v: string) => !v || v === "currentcolor" || v === "none" || v === "inherit";
  for (const m of svg.matchAll(/\b(?:fill|stroke)\s*=\s*"([^"]*)"/gi)) {
    if (!ok(m[1].trim().toLowerCase())) return false;
  }
  for (const m of svg.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)) {
    for (const d of m[1].matchAll(/(?:^|;)\s*(?:fill|stroke)\s*:\s*([^;]+)/g)) {
      if (!ok(d[1].trim().toLowerCase())) return false;
    }
  }
  return true;
}
