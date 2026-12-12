/**
 * Director: context commands (open a thread, switch agent, new chat, load a
 * session) run one at a time, and the newest one wins.
 *
 * Each command gets an AbortSignal. Submitting a command aborts the one
 * running and every one still waiting; waiting ones never start. A command
 * whose signal aborted settles with an AbortError even if its body finished,
 * so its caller applies nothing. The next command starts only after the
 * running one has settled, so two commands never interleave their awaits.
 *
 * This replaces the legacy `connectToken` generation checks.
 */

export class AbortedError extends Error {
  readonly name = "AbortError";
  constructor(readonly label: string) {
    super(`${label} was superseded`);
  }
}

export const isAborted = (err: unknown): boolean => err instanceof Error && err.name === "AbortError";

interface Job {
  label: string;
  ctl: AbortController;
  run: () => Promise<void>;
}

export class Director {
  private queue: Job[] = [];
  private running: Job | undefined;
  private disposed = false;

  /** Run `fn` after the commands ahead of it, superseding all of them. */
  run<T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new AbortedError(label));
    this.running?.ctl.abort();
    for (const waiting of this.queue) waiting.ctl.abort();

    return new Promise<T>((resolve, reject) => {
      const ctl = new AbortController();
      const job: Job = {
        label,
        ctl,
        run: async () => {
          if (ctl.signal.aborted) return reject(new AbortedError(label));
          try {
            const value = await fn(ctl.signal);
            if (ctl.signal.aborted) reject(new AbortedError(label));
            else resolve(value);
          } catch (err) {
            reject(ctl.signal.aborted ? new AbortedError(label) : err);
          }
        },
      };
      this.queue.push(job);
      void this.pump();
    });
  }

  /** The command running now, if any. */
  get current(): string | undefined {
    return this.running?.label;
  }

  /** Abort everything; later `run` calls reject at once. */
  dispose(): void {
    this.disposed = true;
    this.running?.ctl.abort();
    for (const waiting of this.queue) waiting.ctl.abort();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    while (this.queue.length) {
      const job = this.queue.shift()!;
      this.running = job;
      try {
        await job.run();
      } finally {
        this.running = undefined;
      }
    }
  }
}
