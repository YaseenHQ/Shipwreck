import type { Clock, Disposable } from "../../src/protocol";

/** A manual Clock: time moves only through `advance`. */
export class FakeClock implements Clock {
  private time = 0;
  private timers: { at: number; seq: number; cb: () => void }[] = [];
  private seq = 0;

  now(): number {
    return this.time;
  }

  setTimeout(cb: () => void, ms: number): Disposable {
    const t = { at: this.time + Math.max(0, ms), seq: this.seq++, cb };
    this.timers.push(t);
    return { dispose: () => void (this.timers = this.timers.filter((x) => x !== t)) };
  }

  /** Move time forward, firing due timers in order (timers scheduled while firing run if due). */
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.time = due.at;
      due.cb();
    }
    this.time = end;
  }

  pending(): number {
    return this.timers.length;
  }
}
