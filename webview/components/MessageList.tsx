import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isBusy, loadOlder, peekEntry, useEntryKeys, useStore } from "../store";
import { computeWindow, offsetsOf, rowAt, type RowWindow } from "../virtual";
import { Row } from "./EntryView";
import { IconArrowDown } from "../icons";

/* Rows mounted beyond the viewport, in pixels, on each side. */
const OVERSCAN = 800;
/* Within this distance of the end the view follows new content. */
const STICK_PX = 60;
/* Within this distance of the top, older entries are asked for. */
const LOAD_PX = 400;

/** Whether the row at `i` ends a turn: the next row that is not a change summary is a user message, or none. */
function endsTurn(keys: readonly string[], i: number): boolean {
  const e = peekEntry(keys[i]);
  if (!e || e.kind === "user_message" || e.kind === "changes") return false;
  for (let j = i + 1; j < keys.length; j++) {
    const n = peekEntry(keys[j]);
    if (n?.kind === "changes") continue;
    return n?.kind === "user_message";
  }
  return true;
}

/**
 * A mounted row, measured while it is mounted: it stops being observed when it scrolls out of the window.
 * Memoized: when the window moves, rows that stay mounted do not render again.
 */
const RowWrap = memo(function RowWrap({ observer, ...row }: { observer: ResizeObserver | null } & React.ComponentProps<typeof Row>): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!observer || !el) return;
    observer.observe(el);
    return () => observer.unobserve(el);
  }, [observer]);
  return (
    <div ref={ref} data-key={row.entryKey} tabIndex={-1} className="row-wrap">
      <Row {...row} />
    </div>
  );
});

/**
 * The transcript, windowed: only rows near the viewport are mounted, with
 * measured heights standing in for the rest. It follows the newest entry
 * while the view is at the bottom; a ResizeObserver does the following, so
 * streaming text costs no layout read or write of its own.
 */
export const MessageList = memo(function MessageList({
  header,
  footer,
}: {
  header?: React.ReactNode;
  footer?: React.ReactNode;
}): React.JSX.Element {
  const { threadId, keys, hasMore } = useEntryKeys();
  const s = useStore("sessionState", "unresponsive");
  const busy = isBusy(s);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const stick = useRef(true);
  const [win, setWin] = useState<RowWindow>({ start: 0, end: 0, top: 0, bottom: 0, total: 0 });
  // The window last set; compared outside React so an unchanged window schedules no render at all.
  const lastWin = useRef(win);
  const [showJump, setShowJump] = useState(false);
  const firstKey = useRef<string | undefined>(undefined);

  const offsets = useRef<Float64Array>(new Float64Array(1));

  const recompute = useCallback(() => {
    const el = scroller.current;
    const o = offsetsOf(keys.length, (i) => heights.current.get(keys[i]));
    offsets.current = o;
    const next = computeWindow(o, {
      scrollTop: el ? el.scrollTop - (content.current?.offsetTop ?? 0) : 0,
      viewport: el?.clientHeight || 800,
      overscan: OVERSCAN,
      stick: stick.current,
      minTail: 12,
    });
    const w = lastWin.current;
    if (w.start === next.start && w.end === next.end && w.top === next.top && w.bottom === next.bottom) return;
    lastWin.current = next;
    setWin(next);
  }, [keys]);

  // New thread: forget measurements and start at the bottom.
  const [shownThread, setShownThread] = useState(threadId);
  if (shownThread !== threadId) {
    setShownThread(threadId);
    setShowJump(false);
  }
  useLayoutEffect(() => {
    heights.current = new Map();
    stick.current = true;
  }, [threadId]);

  // Older entries were prepended: keep the rows on screen where they were.
  useLayoutEffect(() => {
    const prevFirst = firstKey.current;
    firstKey.current = keys[0];
    const el = scroller.current;
    if (!el || !prevFirst || prevFirst === keys[0] || stick.current) return;
    const at = keys.indexOf(prevFirst);
    if (at > 0) el.scrollTop += offsetsOf(at, (i) => heights.current.get(keys[i]))[at];
  }, [keys]);

  useLayoutEffect(recompute, [recompute]);
  // The observer outlives renders; it recomputes with the latest keys.
  const recomputeRef = useRef(recompute);
  useLayoutEffect(() => {
    recomputeRef.current = recompute;
  }, [recompute]);

  /*
   * Measure mounted rows; follow the bottom when stuck. One callback per frame at most.
   * Made on first render, so it exists before the first rows' layout effects observe them.
   */
  const [observer] = useState(() => {
    if (typeof ResizeObserver !== "function") return null;
    return new ResizeObserver((records) => {
      let changed = false;
      for (const r of records) {
        const el = r.target as HTMLElement;
        const key = el.dataset.key;
        if (!key) continue;
        const h = Math.round(r.borderBoxSize?.[0]?.blockSize ?? el.offsetHeight);
        if (h > 0 && heights.current.get(key) !== h) {
          heights.current.set(key, h);
          changed = true;
        }
      }
      const sc = scroller.current;
      if (sc && stick.current) sc.scrollTop = sc.scrollHeight;
      // Re-renders the list only when the window moved; a row that grows renders nothing else.
      if (changed) recomputeRef.current();
    });
  });
  useEffect(() => () => observer?.disconnect(), [observer]);

  // Forget the heights of entries that are gone.
  useLayoutEffect(() => {
    const h = heights.current;
    if (!h.size) return;
    const present = new Set(keys);
    for (const k of h.keys()) if (!present.has(k)) h.delete(k);
  }, [keys]);

  // Follow the bottom on mount, new rows and thread switch.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [keys, threadId, win.end]);

  const scrollFrame = useRef(0);
  const onScroll = () => {
    if (scrollFrame.current) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      const el = scroller.current;
      if (!el) return;
      const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX;
      stick.current = atEnd;
      setShowJump(!atEnd);
      if (el.scrollTop < LOAD_PX && hasMore) loadOlder();
      recompute();
    });
  };
  useEffect(() => () => cancelAnimationFrame(scrollFrame.current), []);

  const jumpToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    setShowJump(false);
    recompute();
    el.scrollTop = el.scrollHeight;
  };

  /* Alt+Up / Alt+Down: previous or next user message. */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const el = scroller.current;
    if (!el || !keys.length) return;
    e.preventDefault();
    const o = offsets.current;
    const base = content.current?.offsetTop ?? 0;
    const current = rowAt(o, Math.max(0, el.scrollTop - base + 1));
    const step = e.key === "ArrowUp" ? -1 : 1;
    for (let i = current + step; i >= 0 && i < keys.length; i += step) {
      if (peekEntry(keys[i])?.kind !== "user_message") continue;
      stick.current = false;
      el.scrollTop = base + o[i];
      recompute();
      requestAnimationFrame(() => {
        el.querySelector<HTMLElement>(`[data-key="${CSS.escape(keys[i])}"]`)?.focus({ preventScroll: true });
      });
      return;
    }
    if (step > 0) jumpToBottom();
  };

  const liveKey = busy ? keys[keys.length - 1] : undefined;
  const rows: React.ReactNode[] = [];
  for (let i = win.start; i < Math.min(win.end, keys.length); i++) {
    const key = keys[i];
    const end = (!busy || i < keys.length - 1) && endsTurn(keys, i);
    rows.push(
      <RowWrap
        key={key}
        observer={observer}
        threadId={threadId}
        entryKey={key}
        live={key === liveKey}
        turnEnd={end ? (i === keys.length - 1 ? "last" : "earlier") : undefined}
      />,
    );
  }

  return (
    <div className="messages" ref={scroller} onScroll={onScroll} onKeyDown={onKeyDown}>
      {header}
      {keys.length > 0 && (
        <div
          ref={content}
          className="transcript"
          role="log"
          aria-live="off"
          aria-label="Conversation"
          aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
          style={{ paddingTop: win.top, paddingBottom: win.bottom }}
        >
          {hasMore && win.start === 0 && <div className="load-older dim">Loading earlier messages…</div>}
          {rows}
        </div>
      )}
      {footer}
      {showJump && (
        <button className="jump-bottom" onClick={jumpToBottom} title="Jump to latest" aria-label="Jump to latest">
          <IconArrowDown size={14} />
        </button>
      )}
    </div>
  );
});
