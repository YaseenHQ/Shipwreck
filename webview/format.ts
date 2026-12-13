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

/** Like `toLocaleDateString(undefined, { month: "short", day: "numeric" })`. */
export function shortDate(ts: number | string | Date): string {
  return formatter("date", { month: "short", day: "numeric" }).format(new Date(ts));
}

/** Like `toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })`. */
export function shortTime(ts: number | Date): string {
  return formatter("time", { hour: "numeric", minute: "2-digit" }).format(ts);
}

/** Like `toLocaleString()`: the full local date and time. */
export function fullDateTime(ts: number | Date): string {
  return formatter("full", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).format(ts);
}
