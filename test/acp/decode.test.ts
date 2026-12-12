import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TerminalDecoder } from "../../src/acp/decode";
import { ByteRing } from "../../src/acp/terminals/ring";

/** A clipboard write longer than the decoder holds back (real payloads often are). */
const longClipboard = `\u001b]52;c;${"c2VjcmV0".repeat(700)}`;

/** Terminal-like text: any Unicode plus the escape sequences the sanitizer handles. */
const piece = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 12 }),
  fc.constantFrom("\u001b[31m", "\u001b[0m", "\u001b[6n", "\u001b]52;c;c2VjcmV0\u0007", "\u001b]0;title\u0007", "\u001bP$qm\u001b\\", "\u001b[?25h", "\r\n", "✓", "😀"),
  fc.constantFrom(`${longClipboard}\u0007`, `${longClipboard}\u001b\\`, `\u001b]0;${"t".repeat(5000)}\u0007`),
);
const terminalText = fc.array(piece, { maxLength: 30 }).map((p) => p.join(""));

/** Split bytes at the given cut points, sorted and clamped. */
function split(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
  const at = [...new Set(cuts.map((c) => c % (bytes.length + 1)))].sort((a, b) => a - b);
  const parts: Uint8Array[] = [];
  let prev = 0;
  for (const c of [...at, bytes.length]) {
    parts.push(bytes.subarray(prev, c));
    prev = c;
  }
  return parts;
}

describe("terminal decoding", () => {
  it("decodes randomly chunked base64 exactly like a one-shot decode", () => {
    fc.assert(
      fc.property(terminalText, fc.array(fc.nat(), { maxLength: 12 }), (text, cuts) => {
        const bytes = Buffer.from(text, "utf8");
        const whole = new TerminalDecoder().snapshot(bytes.toString("base64"));
        const d = new TerminalDecoder();
        const streamed = split(bytes, cuts).map((p) => d.chunk(Buffer.from(p).toString("base64"))).join("") + d.flush();
        expect(streamed).toBe(whole);
        expect(streamed).not.toContain("\u001b]52");
      }),
      { numRuns: 300 },
    );
  });

  it("drops a clipboard write longer than the hold-back limit that arrives in 1 KB chunks", () => {
    const bytes = Buffer.from(`before ${longClipboard}\u0007after`, "utf8");
    const d = new TerminalDecoder();
    let out = "";
    for (let i = 0; i < bytes.length; i += 1024) out += d.bytes(bytes.subarray(i, i + 1024));
    expect(out + d.flush()).toBe("before after");
  });

  it("keeps colours and drops clipboard writes and terminal queries", () => {
    const d = new TerminalDecoder();
    const out = d.chunk(Buffer.from("\u001b[1;32mok\u001b[0m\u001b]52;c;eA==\u0007\u001b[c\u001b[6n!").toString("base64")) + d.flush();
    expect(out).toBe("\u001b[1;32mok\u001b[0m!");
  });

  it("keeps the newest bytes of a chatty terminal, cut at a character boundary", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ unit: "grapheme", maxLength: 20 }), { maxLength: 40 }), fc.integer({ min: 1, max: 64 }), (chunks, cap) => {
        const ring = new ByteRing(cap);
        for (const c of chunks) ring.append(Buffer.from(c, "utf8"));
        const all = Buffer.from(chunks.join(""), "utf8");
        expect(Buffer.from(ring.bytes())).toEqual(all.subarray(Math.max(0, all.length - cap)));
        expect(ring.truncated).toBe(all.length > cap);
        expect(all.toString("utf8").endsWith(ring.text().replace(/^�+/, ""))).toBe(true);
      }),
    );
  });
});
