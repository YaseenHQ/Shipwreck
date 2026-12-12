/*
 * Windowing math for the transcript: which rows to mount for a scroll
 * position, with variable, measured heights. Pure, so it is tested without a
 * layout engine.
 */

/** Height assumed for a row that has not been measured yet. */
export const ESTIMATED_ROW = 64;

export interface RowWindow {
  /** Rows [start, end) are mounted. */
  start: number;
  end: number;
  /** Space standing in for the rows above and below the window. */
  top: number;
  bottom: number;
  total: number;
}

/** Prefix sums of row heights: offsets[i] is the top of row i, offsets[n] the total. */
export function offsetsOf(n: number, height: (i: number) => number | undefined): Float64Array {
  const offsets = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const h = height(i);
    offsets[i + 1] = offsets[i] + (h === undefined || h <= 0 ? ESTIMATED_ROW : h);
  }
  return offsets;
}

/** First row whose bottom is below `y`. */
export function rowAt(offsets: Float64Array, y: number): number {
  const n = offsets.length - 1;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, Math.max(0, n - 1));
}

/**
 * The rows to mount for a viewport. `stick` pins the window to the end (the
 * view follows the newest entry); then at least `minTail` rows are mounted
 * so a short first paint still fills the view.
 */
export function computeWindow(
  offsets: Float64Array,
  o: { scrollTop: number; viewport: number; overscan: number; stick: boolean; minTail?: number },
): RowWindow {
  const n = offsets.length - 1;
  const total = offsets[n];
  if (n === 0) return { start: 0, end: 0, top: 0, bottom: 0, total };
  const viewport = Math.max(1, o.viewport);
  const top = o.stick ? Math.max(0, total - viewport) : Math.max(0, Math.min(o.scrollTop, total));
  let start = rowAt(offsets, Math.max(0, top - o.overscan));
  let end = rowAt(offsets, top + viewport + o.overscan) + 1;
  if (o.stick) {
    end = n;
    start = Math.min(start, Math.max(0, n - (o.minTail ?? 0)));
  }
  start = Math.max(0, Math.min(start, n - 1));
  end = Math.max(start + 1, Math.min(end, n));
  return { start, end, top: offsets[start], bottom: total - offsets[end], total };
}
