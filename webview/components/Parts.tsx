import React, { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { renderMarkdownBlocks, type MarkdownLinks, type MdBlock } from "../markdown";
import { highlightWithin } from "../highlight";
import type { Part } from "../../src/protocol/domain";
import type { FileContext } from "../../src/types";
import { IconFile, IconLink } from "../icons";
import { post } from "../store";
import { FileContextBadges } from "./FileContextBadges";

/** A part as the view gets it: 0.1.x resource parts may carry editor badges. */
export type ViewPart = Part & { fileContext?: FileContext };

/* A finished block: its HTML never changes, so React sets it once. Closed
   code inside it is highlighted after mount, in idle time. */
const HtmlBlock = memo(function HtmlBlock({ html }: { html: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current && html.includes("data-hl")) highlightWithin(ref.current);
  }, [html]);
  return <div ref={ref} className="mdb" dangerouslySetInnerHTML={{ __html: html }} />;
});

/* An open code fence while the message streams: new text is appended as a
   text node, so the block is never rebuilt and a selection in it survives. */
function OpenFence({ lang, code }: { lang: string; code: string }): React.JSX.Element {
  const ref = useRef<HTMLElement>(null);
  const shown = useRef("");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = shown.current;
    if (code.length >= prev.length && code.startsWith(prev)) {
      if (code.length > prev.length) el.appendChild(document.createTextNode(code.slice(prev.length)));
    } else {
      el.textContent = code;
    }
    shown.current = code;
  }, [code]);
  return (
    <div className="mdb">
      <div className="codeblock open">
        <div className="codeblock-head">
          <span className="codeblock-lang">{lang || "text"}</span>
        </div>
        <pre>
          <code ref={ref} className={`hljs language-${lang}`} />
        </pre>
      </div>
    </div>
  );
}

/* Finished blocks keep their identity, so a chunk renders only the block that changed. */
const Block = memo(function Block({ block }: { block: MdBlock }): React.JSX.Element {
  return block.open ? <OpenFence lang={block.open.lang} code={block.open.code} /> : <HtmlBlock html={block.html} />;
});

/* Blocks in groups: a chunk re-renders the last group, not one element per
   block of a long message. Finished blocks keep their identity between renders. */
const GROUP = 32;

const BlockGroup = memo(
  function BlockGroup({ blocks }: { blocks: readonly MdBlock[] }): React.JSX.Element {
    return (
      <>
        {blocks.map((b, i) => (
          <Block key={i} block={b} />
        ))}
      </>
    );
  },
  (a, b) => a.blocks.length === b.blocks.length && a.blocks.every((x, i) => x === b.blocks[i]),
);

function copyCode(btn: HTMLElement): void {
  const pre = btn.closest(".codeblock")?.querySelector("pre");
  void navigator.clipboard.writeText(pre?.textContent ?? "");
  btn.textContent = "Copied";
  setTimeout(() => (btn.textContent = "Copy"), 1200);
}

/**
 * Markdown, one element per top-level block. While `final` is false the
 * text is streaming: only the last block re-renders per chunk.
 */
export const Markdown = memo(function Markdown({
  text,
  links = "plain",
  final = true,
}: {
  text: string;
  links?: MarkdownLinks;
  final?: boolean;
}): React.JSX.Element {
  const blocks = useMemo(() => renderMarkdownBlocks(text, links, { final }), [text, links, final]);
  const onClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    const copy = target.closest?.(".codeblock-copy") as HTMLElement | null;
    if (copy) {
      copyCode(copy);
      return;
    }
    const file = target.closest?.(".file-link[data-path]") as HTMLElement | null;
    if (file) {
      e.preventDefault();
      post({ type: "openFile", path: file.dataset.path! });
      return;
    }
    const a = target.closest?.("a[href]") as HTMLAnchorElement | null;
    if (a) {
      e.preventDefault();
      const href = a.getAttribute("href") ?? "";
      if (/^(https?|mailto):/i.test(href)) post({ type: "openExternal", url: href });
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    // Anchors open through their native click; code spans need the key.
    if (e.key === "Enter" && target.matches?.("code.file-link[data-path]")) {
      e.preventDefault();
      post({ type: "openFile", path: target.dataset.path! });
      return;
    }
    if (e.key !== "Enter" && e.key !== " ") return;
    const copy = target.closest?.(".codeblock-copy") as HTMLElement | null;
    if (copy) {
      e.preventDefault();
      copyCode(copy);
    }
  };
  return (
    <div className="md" onClick={onClick} onKeyDown={onKeyDown}>
      {Array.from({ length: Math.ceil(blocks.length / GROUP) }, (_, g) => (
        <BlockGroup key={g} blocks={blocks.slice(g * GROUP, (g + 1) * GROUP)} />
      ))}
    </div>
  );
});

function baseName(uri: string): string {
  try {
    const u = new URL(uri);
    const seg = decodeURIComponent(u.pathname).split("/").filter(Boolean);
    return seg[seg.length - 1] ?? uri;
  } catch {
    const parts = uri.split(/[\\/]/);
    return parts[parts.length - 1] || uri;
  }
}

function uriToPath(uri: string): string | undefined {
  try {
    const u = new URL(uri);
    if (u.protocol !== "file:") return undefined;
    let p = decodeURIComponent(u.pathname);
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return p;
  } catch {
    return undefined;
  }
}

export const PartView = memo(function PartView({
  part,
  links,
  final = true,
}: {
  part: ViewPart;
  links?: MarkdownLinks;
  final?: boolean;
}): React.JSX.Element {
  switch (part.type) {
    case "text":
      return <Markdown text={part.text} links={links} final={final} />;
    case "image":
      return <img className="part-image" src={`data:${part.mimeType};base64,${part.data}`} alt="embedded content" />;
    case "resource_link": {
      const p = uriToPath(part.uri);
      return (
        <button className="chip link" title={part.uri} onClick={() => p && post({ type: "openFile", path: p })}>
          <IconLink size={12} /> {part.title || part.name || baseName(part.uri)}
          <FileContextBadges context={part.fileContext} />
        </button>
      );
    }
    case "resource":
      return (
        <div className="part-resource">
          <div className="chip">
            <IconFile size={12} /> {baseName(part.uri)}
            <FileContextBadges context={part.fileContext} />
          </div>
          {part.text != null && <Markdown text={part.text} />}
        </div>
      );
    case "audio":
      return <audio controls src={`data:${part.mimeType};base64,${part.data}`} />;
    case "unsupported":
      return <div className="dim">[{part.originalType} content is not shown]</div>;
  }
});

export const PartsView = memo(function PartsView({
  parts,
  links,
  final = true,
}: {
  parts: readonly ViewPart[];
  links?: MarkdownLinks;
  final?: boolean;
}): React.JSX.Element {
  return (
    <>
      {parts.map((p, i) => (
        // Only the last part of a streaming message can still grow.
        <PartView key={i} part={p} links={links} final={final || i < parts.length - 1} />
      ))}
    </>
  );
});
