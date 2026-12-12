/**
 * Fixed-capacity byte buffer that keeps the newest bytes. Appending costs
 * O(chunk), never O(retained output), so a chatty command does not re-encode
 * its whole tail on every chunk.
 */
export class ByteRing {
  private readonly buf: Uint8Array;
  private start = 0;
  private size = 0;
  /** Every byte ever appended, including dropped ones. */
  total = 0;

  constructor(readonly capacity: number) {
    this.buf = new Uint8Array(Math.max(0, capacity));
  }

  get truncated(): boolean {
    return this.total > this.size;
  }

  append(chunk: Uint8Array): void {
    this.total += chunk.length;
    const cap = this.capacity;
    if (cap === 0) return;
    if (chunk.length >= cap) {
      this.buf.set(chunk.subarray(chunk.length - cap));
      this.start = 0;
      this.size = cap;
      return;
    }
    const end = (this.start + this.size) % cap;
    const first = Math.min(chunk.length, cap - end);
    this.buf.set(chunk.subarray(0, first), end);
    this.buf.set(chunk.subarray(first), 0);
    const overflow = Math.max(0, this.size + chunk.length - cap);
    this.size = Math.min(cap, this.size + chunk.length);
    this.start = (this.start + overflow) % cap;
  }

  bytes(): Uint8Array {
    const cap = this.capacity;
    const out = new Uint8Array(this.size);
    const first = Math.min(this.size, cap - this.start);
    out.set(this.buf.subarray(this.start, this.start + first));
    out.set(this.buf.subarray(0, this.size - first), first);
    return out;
  }

  /** The retained bytes as text, starting at a character boundary when the head was dropped. */
  text(): string {
    let b = this.bytes();
    if (this.truncated) {
      let i = 0;
      while (i < b.length && (b[i] & 0xc0) === 0x80) i++;
      b = b.subarray(i);
    }
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("utf8");
  }
}
