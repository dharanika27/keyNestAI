# Phase 6 (cross-device sync) security review

Scope: uncommitted Phase 6 implementation (Milestones 6.1 to 6.7). Reviewer: `keynest-security-reviewer` (static review plus targeted reads), run twice (the 6.5 conflict gate, then the whole phase). Agents are assistants, not security authorities; independent human review is still required before any release claim.

## Findings and resolutions

| ID | Severity | Finding | Resolution |
|---|---|---|---|
| 6.5-a | Medium | Native push conflicts could never be resolved (`lineage-mismatch`) | Source-specific eligibility: push accepts `publishBlocked` or `native`; pull still only `remoteKnownDiverged`. Regression tests. |
| 6.5-b | Medium | Keep-remote could install stale remote data when a sibling conflict carried a newer remote version | `stale-remote` refusal for keep-remote and keep-both. |
| 6.5-c | Low | Keep-both duplicate was not checked for ID reuse or vault mismatch | In-transaction guard. |
| 6.5-d | Medium | Orphaned pull conflict beside a resolved push conflict could never be resolved | Removed in the same transaction when its remote version is not newer; newer ones are kept. |
| live-1 | Medium | A device pulled its own earlier acknowledged write while holding a pending edit and raised a false conflict | `decidePullChange` skips changes at or below every pending operation's base version. A pending create has no base, so it still conflicts. |
| live-2 | Medium | Keep-local when both sides were deletions re-proposed a delete the server rejects forever | Adopt the remote tombstone (nothing to lose). |
| live-3 | High (availability) | `POST /api/v1/vaults` returned 500 instead of 409 or 404 when the vault ID already existed (expired ORM user read after rollback, `MissingGreenlet`). The mocked client tests had hidden it. | Capture the user ID before the rollback. Backend regression test fails without the fix and passes with it. |
| P6-M2 | Medium | A device-scoped logout left refresh tokens with no device binding alive | Device-scoped logout also revokes unbound tokens; other devices' tokens are untouched. Regression test. |
| P6-M3 | Medium | `joinVault` could overwrite local metadata of a previously forgotten vault with different key material | Refused unless byte-identical; no write when already present. UI regression test. |
| P6-M4 | Medium | `fetchVaultMetadata` trusted server metadata | Validates ID equality, format version, KDF tier, salt length (16), wrapped key length (73), timestamp. Unit tests. |

## Accepted or deferred limitations (not fixed)

- P6-M1: access tokens are stateless and not device-bound, so a revoked device's already-issued token stays valid until it expires (up to 900 s). Revocation blocks refresh and re-login. Accepted by the product owner for Phase 6. Revocation also cannot erase data already on the device.
- P6-L4: `device_id` is client-chosen and is not a credential. Someone who knows the account password can enroll a new device ID after revocation. Revocation constrains only a party without the account password. A "revoke all and rotate password" path is deferred.
- P6-L3: no per-account cap on device enrollment, and concurrent first enrollment of the same device ID can return a 500. Deferred. The composite foreign key `ON DELETE SET NULL` would try to null `user_id`; no code deletes devices today. To be tested before any device deletion is added.
- P6-L2: a pull conflict with newer remote evidence beside a native-lineage record stays unresolvable until the pending push conflict is resolved and keep-local re-adjudicates. No data loss, only a usability dead end.
- P6-L1: the stale-remote skip in `decidePullChange` is silent (no audit record) and rests on server version monotonicity.
- Vault switching has no picker: confirming "This isn't my vault" removes the pointer only, the previous vault stays inert in IndexedDB, and it can be rejoined through account discovery only if byte-identical key material comes back from the server.
- Server rate limits (login 10 per minute per IP, push 60 per minute and pull 120 per minute per user) apply to live test runs. The limiter is in memory, so the live suite is run in groups with the local API restarted between them.
- Keep-both in the live tests uses the real `VaultSession.reencryptUnderNewId` in the lifecycle test; the earlier race tests use a stand-in envelope at repository level.
