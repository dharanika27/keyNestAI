/**
 * SHA-256 digest of ciphertext, as lowercase hex. Used only to bind a publication
 * confirmation to the exact encrypted bytes the user approved — a content fingerprint,
 * never a key and never derived from one. The digest is computed over ciphertext only;
 * no plaintext, password, or key material ever reaches this function.
 *
 * Uses the platform's Web Crypto implementation (`crypto.subtle`), which is standard
 * in every supported browser and in Node 19+. jsdom's `window.crypto` does not expose
 * `subtle` (a known gap in that test DOM, not in real browsers); this module is used
 * only from storage-layer code exercised under the `node` test environment, where the
 * runtime's own global `crypto.subtle` applies.
 */
export async function sha256HexDigest(bytes: Uint8Array): Promise<string> {
  // A fresh copy is always backed by a plain ArrayBuffer, satisfying BufferSource's typing
  // regardless of what buffer type the input was backed by (TypeScript 6's lib.dom.d.ts
  // narrows BufferSource to exclude SharedArrayBuffer-backed views).
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}
