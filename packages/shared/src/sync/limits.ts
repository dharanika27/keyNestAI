/** Client-side limits for sync API v1. Mirrors the server contract (see
 * services/api/README.md). The byte budget is below the server's 16 MiB body cap
 * so that a planned batch is never refused for size. */
export const SYNC_MAX_OPERATIONS_PER_PUSH = 100;
export const SYNC_MAX_PUSH_BODY_BYTES = 8 * 1024 * 1024;

/** Decoded AEAD ciphertext bounds (docs/crypto-design.md §4; server models). */
export const SYNC_MIN_CIPHERTEXT_BYTES = 41;
export const SYNC_MAX_CIPHERTEXT_BYTES = 1_048_576;
