# KeyNest AI — Operation Identity Review (preparation)

Status: review preparation. The protocol is unchanged. No backend or client change is made by this document. A decision is required before any change.

## 1. The current format

Operation IDs are `upsert:<vaultId>:<recordId>:<recordVersion>` and `delete:<vaultId>:<recordId>:<recordVersion>`. The client builds them, and the server stores them as opaque strings. The server accepts any printable ASCII string from 1 to 512 characters with no surrounding whitespace (`services/api/app/api/vaults.py`, `validate_operation_id`).

The identity of an operation therefore depends only on vault, record, and version. It does not depend on the device or the content.

## 2. The risk

Two devices can produce the same operation ID for different content. This happens when both edit the same record from the same base version while offline. Record IDs are random UUIDs, so independent creation of the same ID is rare, but concurrent edits of an existing record are not.

## 3. What already protects the data

Server, idempotency ledger: the ledger is keyed by `(owner, vault, operation_id)`. Each stored operation has a SHA-256 fingerprint of its canonical JSON (`canonical_operation_fingerprint`), which covers every field including ciphertext and timestamps. A repeat with the same ID and the same fingerprint returns `already_applied`. A repeat with the same ID and a different fingerprint returns `conflict` with the server's canonical state. The second device's content is therefore never applied and never silently accepted.

Evidence: the live end-to-end test `handles a partial 409` sends a create with different content under an ID the server already holds, and the server returns `conflict`. An identical replay is acknowledged as `already_applied` by the same test suite.

Client, pull echo: before this milestone's fix, an echo was acknowledged on ID, version, and kind alone. That could have acknowledged another device's operation as ours. The fix (`pullDecision.ts`) now requires the base version and the full content to match, and it requires that this device has attempted the operation. A mismatch is stored as a conflict and the local operation stays pending.

## 4. What is still exposed

- A device that never sees the conflict will not learn that its edit was rejected until it pushes. Its local edit is kept as a conflict payload, but the user may not notice.
- The same-ID collision is detected only at push time. Until then, two devices can both show their own version as current.
- Client-side resolution of an identity clash (keep local, keep remote, keep both) is not built yet. Keep-both would need a new record ID, and that path needs its own operation identity.
- Old clients: no build has shipped. Any build that is in use (dev builds from this repository) uses the current format. A format change must still work with any client that is still running, so the transition must be planned.

## 4a. Residual exposure at a glance

| Scenario | Current behaviour | Data at risk |
| --- | --- | --- |
| Two devices edit record R from the same base, different content | Second push returns `conflict`; local edit kept as conflict payload | No silent loss. Local edit can be overlooked until resolved. |
| Same content from two devices | Second push returns `already_applied` | None. The content is identical. |
| Lost response, same device | Echo confirms the operation after content check | None |
| Echo with different content under our ID | Conflict, local operation kept pending | None |

## 5. Options

Option A, device identifier in the ID. Format becomes `upsert:<vault>:<record>:<version>:<deviceId>`. Two devices can no longer produce the same ID, so the ledger never sees a clash. Requirements: a stable per-install device ID, persisted locally; the server already accepts the format (printable ASCII, under 512 characters); the pull echo must match the full ID, which it already does. Costs: a device ID must be generated and stored, and a reinstall creates a new device identity. Retries from one device still reuse the same ID, so idempotency holds.

Option B, content-addressed ID. Format becomes `upsert:<vault>:<record>:<version>:<hash>`, where the hash covers the base version and the ciphertext. Identical content from two devices gets the same ID, which is harmless because the result is `already_applied`. Different content gets a different ID, so it is never a clash. No device state is needed. Cost: a retry after a re-encryption with a new nonce would produce a new ID, so every operation must reuse the stored ciphertext for retries, which the outbox already does.

Option C, keep the format and rely on the fingerprint. This is the current state. It is safe at the server and in the pull path, but the clash is still visible to users only as a conflict.

Recommendation for review: Option B. It needs no device identity, it is idempotent by content, and it removes the clash entirely. Option A is simpler to reason about, but it adds identity state that must survive restores and reinstalls, and it creates a second copy of the same content when two devices make identical edits.

## 6. Questions the protocol review must answer

1. Idempotency: does each option keep retries of one operation on one ID, and does a replay after a lost response still return `already_applied`?
2. Retries: can a retry ever produce a different ID for the same intent? Option B requires the stored ciphertext to be reused. Confirm the outbox guarantees this.
3. Old clients: which clients can still send the current format, and what does the server do with both formats during the transition? Confirm the ledger handles both.
4. Server compatibility: the ledger key and the fingerprint are unchanged for both options. Confirm the unique index and any tests that assume the current format.
5. Pull echo: the echo check must compare full IDs and content. Confirm that a change under the new format is matched by the same rule.
6. Publication: baseline operations (`upsert:...:1`) use the same format. Confirm the publication design (lineage and renumbering) is unaffected.
7. Keep-both resolution: a new record ID gives new operation IDs. Confirm no collision with the old ID for the same record.

## 7. Required tests before any change

- Two devices, same base, different content: both pushes converge to one applied and one conflict, with no silent loss.
- Same content, two devices: both converge to applied, with no duplicate records.
- Retry of a lost response under each option: `already_applied`, one change in history.
- Mixed formats during transition: old and new IDs coexist in one vault without collision.
- Live API regression suite, unchanged, plus new live cases for the above.

## 8. Decision required

Choose Option B, Option A, or Option C (no change), and approve a separate backend review before any server or client change. The review must cover the questions in section 6.
