/*
 * Date formatting with formatters made once. `toLocaleDateString(locale, options)`
 * and friends build a new Intl formatter on every call, which costs about
 * 50 µs each: the threads list formats a date per row.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(name: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  let f = formatters.get(name);
  if (!f) formatters.set(name, (f = new Intl.DateTimeFormat(undefined, options)));
  return f;
}

/** Formats a valid time; a bad one (agents send their own timestamps) gives "", where Intl would throw. */
function safe(name: string, options: Intl.DateTimeFormatOptions, ts: number | string | Date): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : formatter(name, options).format(d);
}

/** Like `toLocaleDateString(undefined, { month: "short", day: "numeric" })`. */
export function shortDate(ts: number | string | Date): string {
  return safe("date", { month: "short", day: "numeric" }, ts);
}

/** Like `toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })`. */
export function shortTime(ts: number | Date): string {
  return safe("time", { hour: "numeric", minute: "2-digit" }, ts);
}

/** Like `toLocaleString()`: the full local date and time. */
export function fullDateTime(ts: number | Date): string {
  return safe("full", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }, ts);
}
