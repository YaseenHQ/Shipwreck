/**
 * Terminal output decoding for agent-owned (v2) and client (v1) terminals.
 *
 * v2 `terminal_output_chunk.data` is base64 on its own per chunk; the bytes
 * of consecutive chunks may split UTF-8 characters and escape sequences
 * (`v2/terminals`). One decoder per terminal keeps that state, so the text
 * it returns is always whole characters with no half-sanitized sequence.
 *
 * Sanitizing keeps colours (SGR) and ordinary cursor control, and drops
 * what would let agent output act on the user's machine: clipboard writes
 * (OSC 52) and requests that make a terminal answer (device status,
 * attributes, colour and setting queries).
 */

/**
 * Longest escape sequence held back waiting for its end. A longer control
 * sequence (CSI) passes through as text; a longer string sequence (OSC, DCS,
 * APC, PM, SOS) is dropped up to its terminator, however many chunks that
 * takes, so a long clipboard write cannot slip out half-sanitized.
 */
const MAX_CARRY = 4096;

export function base64Bytes(data: string): Uint8Array {
  return Buffer.from(data, "base64");
}

export class TerminalDecoder {
  private utf8 = new TextDecoder("utf-8");
  private carry = "";
  /** Dropping an overlong string sequence: its introducer, until BEL (OSC) or ST. */
  private skip: string | undefined;
  /** The last dropped character was ESC: a following backslash ends the sequence. */
  private skipEsc = false;

  /** Decode one chunk of raw bytes. */
  bytes(chunk: Uint8Array): string {
    return this.clean(this.utf8.decode(chunk, { stream: true }));
  }

  /** Decode one base64 chunk (`terminal_output_chunk.data`). */
  chunk(data: string): string {
    return this.bytes(base64Bytes(data));
  }

  /** A full output snapshot (`terminal_update.output.data`): replaces everything held so far. */
  snapshot(data: string): string {
    this.reset();
    const text = this.chunk(data);
    return text + this.flush();
  }

  /** End of output: whatever is still held is returned as is (sanitized). */
  flush(): string {
    let tail = this.carry + this.utf8.decode();
    this.carry = "";
    if (this.skip) tail = this.skipString(tail) ?? "";
    this.skip = undefined;
    return sanitize(tail, true).out;
  }

  reset(): void {
    this.utf8 = new TextDecoder("utf-8");
    this.carry = "";
    this.skip = undefined;
    this.skipEsc = false;
  }

  private clean(text: string): string {
    if (this.skip) {
      const rest = this.skipString(text);
      if (rest === undefined) return "";
      text = rest;
    }
    const { out, carry } = sanitize(this.carry + text, false);
    this.carry = "";
    if (carry.length <= MAX_CARRY) {
      this.carry = carry;
      return out;
    }
    if (!isString(carry[1])) return out + carry;
    this.skip = carry[1];
    this.skipEsc = false;
    const rest = this.skipString(carry.slice(2));
    return rest === undefined ? out : out + this.clean(rest);
  }

  /** Drop text up to the end of the skipped sequence; the text after it, or undefined while still inside. */
  private skipString(text: string): string | undefined {
    for (let j = 0; j < text.length; j++) {
      const c = text[j];
      if (this.skipEsc && c === "\\") {
        this.skip = undefined;
        this.skipEsc = false;
        return text.slice(j + 1);
      }
      this.skipEsc = c === ESC;
      if (c === BEL && this.skip === "]") {
        this.skip = undefined;
        return text.slice(j + 1);
      }
    }
    return undefined;
  }
}

/** OSC, DCS, SOS, PM, APC: string sequences, which run until BEL (OSC) or ST. */
function isString(kind: string | undefined): boolean {
  return kind === "]" || kind === "P" || kind === "_" || kind === "^" || kind === "X";
}

const ESC = "\u001b";
const BEL = "\u0007";

/**
 * Remove unsafe sequences. Returns the safe text and, unless `final`, an
 * incomplete trailing sequence to prepend to the next chunk.
 */
export function sanitize(text: string, final: boolean): { out: string; carry: string } {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const esc = text.indexOf(ESC, i);
    if (esc < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, esc);
    const seq = scan(text, esc);
    if (!seq) {
      // Incomplete: hold it back for the next chunk.
      if (!final) return { out, carry: text.slice(esc) };
      out += unsafeTail(text.slice(esc)) ? "" : text.slice(esc);
      return { out, carry: "" };
    }
    if (!seq.drop) out += text.slice(esc, seq.end);
    i = seq.end;
  }
  return { out, carry: "" };
}

/** An unterminated OSC/DCS at the very end of output is dropped when it is one we would drop. */
function unsafeTail(s: string): boolean {
  return s.startsWith(`${ESC}]`) || s.startsWith(`${ESC}P`);
}

/** Parse the escape sequence at `at`; undefined while it is incomplete. */
function scan(text: string, at: number): { end: number; drop: boolean } | undefined {
  const kind = text[at + 1];
  if (kind === undefined) return undefined;
  if (kind === "[") {
    // CSI: parameters 0x30-0x3F, intermediates 0x20-0x2F, final 0x40-0x7E.
    let j = at + 2;
    while (j < text.length && /[\x30-\x3f]/.test(text[j])) j++;
    const paramsEnd = j;
    while (j < text.length && /[\x20-\x2f]/.test(text[j])) j++;
    if (j >= text.length) return undefined;
    const final = text[j];
    if (!/[\x40-\x7e]/.test(final)) return { end: j, drop: true };
    const inter = text.slice(paramsEnd, j);
    // Device status, device attributes, window reports, DECRQM and DECREQTPARM all make the terminal answer.
    const query = final === "n" || final === "c" || final === "t" || final === "x" || (inter === "$" && final === "p");
    return { end: j + 1, drop: query };
  }
  if (isString(kind)) {
    // String sequences end with BEL (OSC only) or ST (ESC \). One longer
    // than MAX_CARRY is dropped whole, the same as when it arrives in pieces.
    const end = (j: number, stEnd: number) => ({ end: stEnd, drop: stEnd - at > MAX_CARRY || dropString(kind, text.slice(at + 2, j)) });
    for (let j = at + 2; j < text.length; j++) {
      if (text[j] === BEL && kind === "]") return end(j, j + 1);
      if (text[j] === ESC) {
        if (j + 1 >= text.length) return undefined;
        if (text[j + 1] === "\\") return end(j, j + 2);
      }
    }
    return undefined;
  }
  // Two-character escapes (ESC 7, ESC =, ESC ( B …); keep them.
  if (kind === "(" || kind === ")" || kind === "*" || kind === "+" || kind === "#" || kind === "%") {
    if (text[at + 2] === undefined) return undefined;
    return { end: at + 3, drop: false };
  }
  return { end: at + 2, drop: kind === "Z" /* DECID asks for attributes */ };
}

function dropString(kind: string, body: string): boolean {
  if (kind === "]") {
    const code = body.split(";", 1)[0];
    // 52 writes or reads the clipboard; any "?" argument asks the terminal to report.
    return code === "52" || /;\?/.test(body) || body === "?";
  }
  if (kind === "P") return /^[$+]q/.test(body);
  // APC, PM and SOS carry nothing to display.
  return true;
}
