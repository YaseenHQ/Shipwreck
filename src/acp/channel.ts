import type * as acp from "@agentclientprotocol/sdk";

export type Message = acp.AnyMessage;
export type Stream = acp.Stream;

type Waiter = { id: string | number; resolve: (m: Message) => void; reject: (e: unknown) => void };

/** The stream closed before the awaited response arrived. */
export class ChannelClosedError extends Error {
  constructor() {
    super("Agent process closed the connection");
    this.name = "ChannelClosedError";
  }
}

/**
 * Owns one agent byte stream for its whole life. Negotiation sends raw
 * frames on it, then hands it to an SDK connection through a `view()`.
 * Closing a view only detaches it: a failed SDK initialize can be followed
 * by a v1 retry on the same process. `end()` closes the agent's stdin.
 */
export class Channel {
  private readonly writer: WritableStreamDefaultWriter<Message>;
  private readonly reader: ReadableStreamDefaultReader<Message>;
  private sink: ReadableStreamDefaultController<Message> | undefined;
  private backlog: Message[] = [];
  private waiter: Waiter | undefined;
  private done = false;
  private resolveClosed!: () => void;
  /** Resolves once the agent's output ended (EOF or a read error). */
  readonly closed = new Promise<void>((r) => (this.resolveClosed = r));
  private pumping = false;

  constructor(
    raw: Stream,
    private readonly tap?: (dir: "in" | "out", m: Message) => void,
  ) {
    this.writer = raw.writable.getWriter();
    this.reader = raw.readable.getReader();
    this.writer.closed.catch(() => undefined);
  }

  get ended(): boolean {
    return this.done;
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    void (async () => {
      try {
        for (;;) {
          const next = await this.reader.read();
          if (next.done) break;
          this.deliver(next.value);
        }
      } catch {
        /* a read error ends the stream like EOF */
      }
      this.finish();
    })();
  }

  private deliver(m: Message): void {
    this.tap?.("in", m);
    const w = this.waiter;
    if (w && isResponseTo(m, w.id)) {
      this.waiter = undefined;
      w.resolve(m);
      return;
    }
    if (this.sink) this.sink.enqueue(m);
    else this.backlog.push(m);
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    const w = this.waiter;
    this.waiter = undefined;
    w?.reject(new ChannelClosedError());
    this.closeSink();
    this.resolveClosed();
  }

  private closeSink(): void {
    const s = this.sink;
    this.sink = undefined;
    try {
      s?.close();
    } catch {
      /* already closed by its reader */
    }
  }

  /** Write one frame to the agent. */
  async send(m: Message): Promise<void> {
    this.tap?.("out", m);
    await this.writer.write(m);
  }

  /**
   * Send a request and wait for its response, outside any SDK connection.
   * Everything else that arrives meanwhile is kept for the next view.
   */
  exchange(request: Message & { id: string | number }, signal?: AbortSignal): Promise<Message> {
    if (this.waiter) return Promise.reject(new Error("an exchange is already pending"));
    if (this.done) return Promise.reject(new ChannelClosedError());
    const p = new Promise<Message>((resolve, reject) => {
      this.waiter = { id: request.id, resolve, reject };
      signal?.addEventListener(
        "abort",
        () => {
          if (this.waiter?.id !== request.id) return;
          this.waiter = undefined;
          reject(signal.reason ?? new Error("aborted"));
        },
        { once: true },
      );
    });
    this.pump();
    this.send(request).catch((e: unknown) => {
      if (this.waiter?.id === request.id) {
        this.waiter = undefined;
        // A failed write means the agent's stdin is gone.
        void e;
        this.finish();
      }
    });
    return p;
  }

  /** A fresh message stream for an SDK connection; detaches the previous view. */
  view(): Stream {
    this.closeSink();
    const readable = new ReadableStream<Message>({
      start: (c) => {
        if (this.done) {
          for (const m of this.backlog.splice(0)) c.enqueue(m);
          c.close();
          return;
        }
        this.sink = c;
        for (const m of this.backlog.splice(0)) c.enqueue(m);
      },
      cancel: () => {
        // The SDK connection was closed: stop feeding it, keep the agent.
        this.sink = undefined;
      },
    });
    const writable = new WritableStream<Message>({
      write: (m) => this.send(m),
      // Closing a view must not end the agent's stdin.
      close: () => undefined,
      abort: () => undefined,
    });
    this.pump();
    return { readable, writable };
  }

  /** Close the agent's stdin (the ACP shutdown signal). */
  async end(): Promise<void> {
    try {
      await this.writer.close();
    } catch {
      /* already closed or errored */
    }
  }
}

function isResponseTo(m: Message, id: string | number): boolean {
  const r = m as { id?: unknown; method?: unknown };
  return r.method === undefined && r.id === id;
}
