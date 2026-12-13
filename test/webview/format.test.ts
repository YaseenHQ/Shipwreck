// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { fullDateTime, shortDate, shortTime } from "../../webview/format";

/* The cached formatters must print exactly what the per-call toLocale* methods printed. */
describe("date formatting", () => {
  const times = [0, 1_700_000_000_000, 1_735_689_599_000, Date.UTC(2026, 5, 1, 13, 5)];

  it("matches the toLocale* output it replaces", () => {
    for (const t of times) {
      const d = new Date(t);
      expect(shortDate(t)).toBe(d.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
      expect(shortTime(d)).toBe(d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
      expect(fullDateTime(d)).toBe(d.toLocaleString());
    }
  });

  it("gives old threads a short date and recent ones a relative time", async () => {
    // The threads row module reaches the store, which needs the webview API.
    (globalThis as Record<string, unknown>).acquireVsCodeApi ??= () => ({ postMessage() {}, getState() {}, setState() {} });
    const { relTime } = await import("../../webview/components/ThreadRow.js");
    const old = Date.now() - 30 * 86_400_000;
    expect(relTime(old)).toBe(new Date(old).toLocaleDateString(undefined, { month: "short", day: "numeric" }));
    expect(relTime(Date.now() - 5 * 60_000)).toBe("5m");
  });

  it("shows nothing for a timestamp that is not a date instead of breaking the list", async () => {
    const { relTime } = await import("../../webview/components/ThreadRow.js");
    expect(relTime("not a date" as unknown as number)).toBe("");
    expect(shortDate("garbage")).toBe("");
    expect(shortTime(NaN)).toBe("");
    expect(fullDateTime(new Date("x"))).toBe("");
  });
});
