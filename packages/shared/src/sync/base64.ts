const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function symbol(sextet: number): string {
  return ALPHABET.charAt(sextet & 63);
}

/** RFC 4648 standard base64 with padding — the encoding the server requires
 * (canonical padded form, validated server-side). Pure, no dependencies, so it
 * is usable in any runtime and sized deterministically. */
export function encodeBase64(bytes: Uint8Array): string {
  let output = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const triple = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
    output += symbol(triple >> 18) + symbol(triple >> 12) + symbol(triple >> 6) + symbol(triple);
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const triple = (bytes[index] ?? 0) << 16;
    output += symbol(triple >> 18) + symbol(triple >> 12) + "==";
  } else if (remaining === 2) {
    const triple = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8);
    output += symbol(triple >> 18) + symbol(triple >> 12) + symbol(triple >> 6) + "=";
  }
  return output;
}

/** Length of the padded base64 encoding of `byteLength` bytes. */
export function encodedBase64Length(byteLength: number): number {
  return 4 * Math.ceil(byteLength / 3);
}

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Strict inverse of `encodeBase64`. Accepts only the canonical padded form:
 * padding solely at the end, and zero bits in the unused low positions of a
 * padded group. Anything else throws, so a remote payload is never decoded
 * from ambiguous text and every accepted string re-encodes to itself.
 */
export function decodeBase64(text: string): Uint8Array {
  if (text.length % 4 !== 0 || !CANONICAL_BASE64.test(text)) {
    throw new RangeError("Malformed base64");
  }
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  if (padding === 2 && (sextet(text, text.length - 3) & 0xf) !== 0) {
    throw new RangeError("Non-canonical base64 padding");
  }
  if (padding === 1 && (sextet(text, text.length - 2) & 0x3) !== 0) {
    throw new RangeError("Non-canonical base64 padding");
  }

  const output = new Uint8Array((text.length / 4) * 3 - padding);
  let outIndex = 0;
  for (let base = 0; base < text.length; base += 4) {
    const v0 = sextet(text, base);
    const v1 = sextet(text, base + 1);
    const v2 = text.charAt(base + 2) === "=" ? 0 : sextet(text, base + 2);
    const v3 = text.charAt(base + 3) === "=" ? 0 : sextet(text, base + 3);
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    const bytes = [(triple >> 16) & 0xff, (triple >> 8) & 0xff, triple & 0xff];
    for (const byte of bytes) {
      if (outIndex < output.length) {
        output[outIndex] = byte;
        outIndex += 1;
      }
    }
  }
  return output;
}

function sextet(text: string, index: number): number {
  return ALPHABET.indexOf(text.charAt(index));
}
