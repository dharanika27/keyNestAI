# KeyNest AI — Offline & Synchronization Design

Status note: this document began as a design proposal. The current client and API behavior through Phase 6, Milestone 6.6 is summarized in section 18; where the earlier proposal says a capability is future work, use that implementation-status section for what is built today.

## 1. Scope and offline-first guarantee

This document defines Phase 3.3, Milestone 4: Sync Protocol Design and API Contract. It is a design-and-test-planning milestone only. It does not implement uploads, downloads, conflict resolution, device enrollment, cloud synchronization, or a background sync worker.

After a vault has been created or unlocked once, listing, searching, creating, editing, deleting, password generation, locking, and queueing synchronization require no network access. Network access is required only to discover remote vaults and reconcile changes.

## 2. Current local foundation

The IndexedDB V2 foundation is not a sync implementation:

- V1 `vaultMetadata` and `records` are preserved during the in-place V2 upgrade.
- V2 adds `syncOutbox`, `syncState`, `conflictRecords`, and `tombstones`.
- `syncOutbox` uses stable operation IDs: `upsert:<vaultId>:<recordId>:<recordVersion>` and `delete:<vaultId>:<recordId>:<recordVersion>`.
- Outbox upserts contain the opaque encrypted envelope. Deletes contain no ciphertext and are represented locally by a tombstone.
- A record mutation and its matching outbox/tombstone update occur in one IndexedDB read-write transaction. The shared repository CAS contract prevents stale local writes and resurrecting deleted records.
- The local checkpoint contains a vault ID, format version, last successful sync time, opaque remote cursor, and update time. It contains no key or password material.
- The foundation currently performs no network calls, retries, uploads, downloads, checkpoint persistence after server reconciliation, conflict payload preservation, or automatic synchronization.

These stores are compatible with the protocol below. No IndexedDB schema or record schema change is required for Phase 6 design alone.

### 2.1 Legacy outbox migration (V2 to V3) and acknowledged history

The V3 upgrade converts V2 outbox rows in place. The following facts constrain what the migration can safely infer:

- V2 never persisted acknowledged outbox history. The V2 code had no acknowledgement path, so every V2 outbox row is an operation that has never been confirmed by the server. A V2 database contains no record of earlier operations that were acknowledged and removed.
- A V2 record's pending history is therefore either a complete chain from version 1, or an incomplete chain. An incomplete chain has two possible causes: the record was written before the outbox existed (V1-era data), or an earlier operation was removed. Under V2 the second cause cannot occur, so an incomplete chain means the first.
- The migration does not guess. A chain that has a gap, a final version that disagrees with the surviving record or tombstone, or a delete at the wrong position is kept with state `held` and a `reviewReason`. Held rows are never sent, and the planner ignores them.
- Malformed rows are moved to the `quarantinedOutbox` store verbatim. They are never replayed and never deleted without first being copied.
- Records written before the outbox existed are not enqueued. Their first edit creates an upsert whose base version has no server counterpart, so the server rejects it. Publishing such records requires an explicit first-sync decision (see section 17).

Support for migrating an acknowledged prefix (a pending edit whose earlier operations were acknowledged and removed) is deferred. It cannot be distinguished from a V1-era record using V2 data, and a safe rule needs a durable per-record acknowledgement marker. That marker is written only by the coordinator's acknowledgement flow, which does not yet exist. Until it does, a pending run without a complete chain stays held. The migration may be revisited once the coordinator and a durable acknowledgement flow are implemented. The V3 schema adds no acknowledged-version marker in this milestone.

### 2.2 Baseline publication of pre-outbox records (open decision)

Records written before the outbox existed have no operations, so they never reach the server. Publishing them requires a decision that this milestone does not make.

The constraint comes from the server contract (`services/api/app/api/vaults.py`):

- A create is accepted only at `record_version` 1. Any other version with no base is a conflict.
- An update is accepted only when the server's current version equals `base_version`, and the server assigns `base_version + 1`.
- The client's reducer requires the server's result to equal `serverRecordVersion(kind, localVersion)`.

A local record at version N therefore cannot be created on the server at N. Sending it as a create makes the server assign 1, which the reducer rejects as `result-mismatch`. The envelope's AAD (`format|vaultId|recordId|purpose`) excludes the version, so the local version is metadata that can change without re-encryption.

Remote collisions are already safe. If the server holds a record with the same ID, a create returns `conflict` with the canonical state (vaults.py around lines 630–667). The existing push-reject path stores the local ciphertext and the remote ciphertext as a conflict. Nothing is overwritten.

Alternatives:

1. Renumber, then create. Rewrite each pre-outbox record's local version to 1 in one transaction, then enqueue `upsert:<vault>:<record>:1` with a null base. Later edits continue from 1. This needs no protocol or backend change. Costs: the local version changes under any open `VaultSession` that holds the old version, so its next compare-and-swap fails and must refresh. Local version history is not kept, which discards no secret or ciphertext.
2. Add a backend baseline-create contract that accepts an explicit `record_version` N with a null base. This keeps local numbering. It changes the server invariant `record_version = base + 1`, needs a migration and new authorization tests, and is a backend change.
3. Keep a local offset map between local and server versions. This keeps numbering without a backend change, but it breaks the reducer's `serverRecordVersion` invariant and adds a second version space to every comparison.
4. Keep pre-outbox records local-only until the user explicitly publishes them. This is a product decision: publication sends every ciphertext in the vault to the server.

Recommended direction: alternative 1, with publication gated on explicit user confirmation, and a remote collision always stored as a conflict for review. Interrupted publication is safe under this approach because the operation ID is stable: a replay returns `already_applied`, and an unsent operation is recovered to pending. Until a decision is recorded, V1-era records stay local-only and are not enqueued.

## 3. Security boundary and envelope

Every network record is an encrypted envelope opaque to the API:

```text
{
  vault_id,
  record_id,
  version,
  base_version,
  operation_id,
  format_version,
  created_at_ms,
  updated_at_ms,
  ciphertext_b64,
  device_id
}
```

`ciphertext_b64` is an AEAD ciphertext. `vault_id`, `record_id`, timestamps, versions, and ciphertext size are metadata visible to the backend. The server must never receive or attempt to log the master password, derived key, vault key, plaintext record fields, recovery key, private sharing key, or authentication/session secrets. The sync API must use strict schemas and may accept only format version 1 envelopes in the current contract.

The client encrypts with the vault key and binds the record ID, vault ID, version, and format version through the AEAD AAD as specified in `docs/crypto-design.md`. The backend stores opaque ciphertext only. It may perform version, format, ownership, and authorization checks, but must not parse plaintext.

## 4. Stable operation IDs and server versions

The record lifecycle uses two independent values:

- `record_id` is immutable and identifies the logical record.
- `version` is per-record and starts at 1. Every accepted non-conflicting update or deletion increments the canonical server record from the mutation's expected base version. The current canonical version is independent of wall-clock timestamps.
- `operation_id` is assigned once by the client and is stable across retries. `upsert:<vaultId>:<recordId>:<version>` and `delete:<vaultId>:<recordId>:<version>` are the IndexedDB V2 conventions and remain the operation-ID format.
- A vault-scoped `change_seq` is an append-only, monotonically increasing server sequence for accepted and observable synchronization changes. It is not a record version and is not reused across vaults.
- `device_id` identifies the producing device for audit and conflict attribution. It is not used as a synchronization ordering mechanism.

`updated_at_ms` is descriptive client time only. Conflict correctness depends on `base_version`, canonical server `version`, operation IDs, and the sequence log, never on clocks.

## 5. Vault discovery and resume

A client must authenticate, then discover vaults with the existing owner-scoped discovery contract:

```text
GET /api/v1/vaults
```

The response includes the owned vault ID, format version, KDF tier, and created time. It does not include KDF salt, wrapped vault key, records, or derived key material; the existing `GET /api/v1/vaults/{vault_id}` endpoint supplies vault metadata only after ownership is established.

For every discovered vault, the client:

1. Locates matching local metadata and the last durable `SyncCheckpoint`.
2. Refuses reconciliation when local metadata format or vault ownership is unknown.
3. Pushes pending outbox operations first or follows a documented deterministic order. The implementation must choose one order and may use small record batches, but must never clear a local outbox entry until its operation has a successful acknowledged result.
4. Pulls accepted changes after the checkpoint using an opaque cursor.
5. Applies only newer canonical versions and does not apply an old upsert over a local tombstone or a newer local envelope.
6. Stores a new checkpoint only after all page changes for that page have been durably committed locally.
7. Replaces an expired or invalid cursor with a fresh reconciliation; no stale checkpoint is treated as proof that an offline state is complete.

A resumed offline session starts from the persisted outbox and checkpoint, not from browser memory. `lastSuccessfulSyncAt` is informational only; the `remoteCursor` is authoritative for incremental resumption when valid.

## 6. Current pagination analysis

`GET /api/v1/vaults/{vault_id}/records` currently orders by `(updated_at_ms, record_id)` and uses a keyset cursor encoded as the last returned timestamp and record ID. This behavior has serious reconciliation gaps:

- An update can move a row later in the ordering after the client has already passed it. The row may be missed or observed twice depending on page timing.
- A row updated with a timestamp earlier than its prior value can move backward and escape a cursor that was already advanced past its former position.
- Concurrent creates or deletes do not participate in a database snapshot. A create can appear after its ID/time key should have been passed, and a deletion can make the next page shape change.
- The cursor has no server snapshot boundary and no row-change identity. Repeating an interrupted request therefore does not prove the repeated pages describe the same database state.

Consequently, the existing timestamp-and-record-ID pagination is not snapshot-consistent. It is suitable for an inspectable live list but not as the authoritative basis for synchronization.

## 7. Reconciliation alternatives

### Immutable server change sequence

The selected approach is an append-only, per-vault change sequence containing accepted record changes and tombstones. A change has an opaque `change_seq`, vault ID, record ID, operation ID, version, and either an encrypted envelope or tombstone metadata. Each read transaction establishes one database snapshot, finds a stable upper boundary, and serves changes with `change_seq` after the requested cursor up to that boundary in pages.

Trade-offs:

- Provides strong incremental recovery with a sequence cursor.
- Rejects stale mutations without silently appending them as canonical state.
- Detects misses and duplicates with monotonic sequence and operation-ID checks.
- Requires a new change-log table, sequence indexing, retention policy, and careful transaction atomicity with the canonical record row.
- The log grows over time and requires compaction/retention for old records that can no longer be needed by eligible clients.

### Snapshot-based pagination

A snapshot token could identify a PostgreSQL transaction state; each page would read the same snapshot. Trade-offs:

- Avoids rows appearing and disappearing between pages within one reconciliation cycle.
- Requires snapshot coordination, paged replica consistency, cursor state that remains reusable for a bounded window, and a follow-up scan for changes created after the snapshot.
- Timestamp ties and live keyset drift remain solvable, but snapshot tokens and connection/session lifetime add infrastructure complexity.
- A snapshot of the canonical table alone can omit an accepted create if it was committed after snapshot establishment, which must be captured by the next reconciliation cycle.

### Bounded repeated scans

A bounded scan could repeatedly paginate the full vault and compare record versions against a client snapshot. Trade-offs:

- Requires no change-log migration.
- Can be costly, may exceed mobile limits, and provides no proof of eventual completeness under sustained writes.
- Clients still need tombstones and full-state comparison; bounded retries may miss rows forever or continuously restart.
- It is operationally simple only at small vault sizes and is not suitable as the authoritative protocol.

The selected approach is the immutable server change sequence. It has the clearest correctness argument and supports resumable interrupted pagination. If transaction snapshots and sequence tokens are available, each page is also served from one stable snapshot boundary. The server always creates a sequence change and canonical-record update atomically.

## 8. Proposed API contracts

No endpoint behavior or schema is changed by this milestone. The following is the future contract to implement in Phase 6.

### Existing discovery contract

```text
GET /api/v1/vaults
GET /api/v1/vaults/{vault_id}
GET /api/v1/vaults/{vault_id}/records
POST /api/v1/vaults/{vault_id}/records
PUT  /api/v1/vaults/{vault_id}/records/{record_id}
DELETE /api/v1/vaults/{vault_id}/records/{record_id}
```

The existing single-record create/update/delete contracts remain useful primitives, but a sync implementation should provide a batch operation endpoint so a retry can carry the stable operation ID and server can atomically record the operation outcome.

### Proposed reconciliation contract

```text
POST /api/v1/vaults/{vault_id}/sync/operations
GET  /api/v1/vaults/{vault_id}/sync/changes?cursor=<opaque>&limit=100
GET  /api/v1/vaults/{vault_id}/sync/changes/{change_seq}
GET  /api/v1/vaults/{vault_id}/sync/checkpoint
```

A sync operation request contains an array with a maximum documented size and each operation includes:

```text
operation_id
kind: "upsert" | "delete"
record_id
base_version
record_version
format_version
created_at_ms / updated_at_ms / deleted_at_ms
ciphertext_b64 (upsert only)
```

The operation response contains one result per operation, preserving request order:

```text
{
  "operation_id",
  "status": "applied" | "already_applied" | "conflict" | "not_found",
  "record_version",
  "change_seq",
  "ciphertext_b64",
  "deleted_at_ms"
}
```

The response must not include plaintext or key material. It may include the canonical encrypted envelope or tombstone metadata needed to reconcile the local copy.

The change response contains:

```text
{
  "snapshot_seq",
  "cursor",
  "changes": [
    {
      "change_seq",
      "operation_id",
      "record_id",
      "version",
      "kind": "upsert" | "delete",
      "ciphertext_b64",
      "format_version",
      "created_at_ms",
      "updated_at_ms",
      "deleted_at_ms"
    }
  ],
  "has_more"
}
```

Phase 3.3 Milestone 7 implements this pull contract at `GET /api/v1/vaults/{vault_id}/sync/pull`. Each request is an owner-scoped read transaction and uses the committed per-vault `last_change_seq` as that page's upper boundary. It returns immutable rows in ascending `change_seq` order and does not use timestamps for pagination. The response's `snapshot_seq` is the page boundary, while `end_of_stream` means no unconsumed retained change remains at that boundary.

This implementation is resumable but is not cross-page snapshot-consistent. A new page establishes a new live upper boundary, so concurrent pushes may appear in later pages. Clients store each returned cursor only after all page changes are durably applied locally. A malformed or owner/vault-mismatched cursor returns `400`; a signed cursor ahead of the live sequence returns `409`; and a valid cursor below the retained prefix returns `410` so reconciliation can restart instead of silently hiding missed history. Empty streams return an empty change list, `has_more=false`, and `end_of_stream=true`. Duplicate reads of the same cursor return the same retained sequence page until later writes advance the stream.

The opaque cursor binds vault ID and authenticated owner with an HMAC. It carries only protocol version, owner, vault, and last successfully delivered sequence; it is rejected across users or vaults and is never a durable proof that local data is complete.

## 9. Idempotent retry behavior

The server needs a durable per-owner operation outcome table. It must be unique on `(owner_user_id, vault_id, operation_id)` and store only operation metadata, canonical outcome version, change sequence, and non-secret response data. It must also store a canonical fingerprint of the submitted envelope for exact-retry validation.

- A create operation uses `operation_id` and is atomic with record version 1 and a new change-log entry.
- An update or delete requires its submitted `base_version` to equal the canonical record version and for the record to be a live record.
- Repeating an exact operation after an HTTP timeout returns `already_applied` with the original server version and change sequence. The operation does not execute again and does not append a second change.
- Reusing an operation ID with a different payload, base version, record version, or ciphertext returns `409 Conflict` without mutating state.
- An operation that was not accepted because it is stale returns `409 Conflict` and identifies the canonical server version. It does not become a canonical mutation and does not replace the server record.
- An operation accepted once, then followed by a later legitimate server update, remains the original immutable change entry and has the original operation ID. Replaying the later operation's stale result is still recognized through the operation-ID table, but it cannot regress the record.
- If an interrupted client does not receive an acknowledgement, it retries the original operation ID. If server state proves the exact operation was applied, it receives the original result and can then remove the outbox entry.
- Delete retries with the exact same operation ID, base version, and deletion payload are `already_applied`. A different delete key, base version, or key/payload combination is `409 Conflict`.

The existing delete endpoint already has exact tombstone retry behavior based on `base_version` and `delete_idempotency_key`; the future operation table should generalize that behavior without weakening the exact-payload check.

## 10. Conflict behavior

A conflict occurs when `base_version != canonical_version`, including an update or delete based on a version that no longer exists. It is also possible when an update races an update, an update races a delete, or one client creates a record ID that already exists.

Version race outcomes are CAS operations. The server never compares timestamps and never chooses the newer timestamp as the winner.

For two encrypted versions to be preserved:

1. The winning accepted operation remains canonical and is recorded in the immutable change log.
2. The losing operation returns `409 Conflict` with canonical record metadata and, for a live record, the canonical encrypted envelope; tombstone metadata is returned for a canonical deletion.
3. The client stores a local conflict record containing the stable record ID, local operation/envelope or local deletion intent, canonical remote envelope or tombstone, both versions, detection time, and unresolved status.
4. The current local and canonical encrypted records remain separately addressable. The client must not overwrite the local copy, overwrite the canonical change, or silently auto-merge fields.
5. A user resolution may create a new record ID containing preserved content or explicitly replace a canonical record through a new operation whose `base_version` is the current server version. The resolution must never reuse an old operation ID to hide the user action.
6. Conflict payloads remain encrypted and are never decrypted by the server. If server-side conflict branch retention is needed for client restart, a future migration should add encrypted branch records keyed by conflict ID; it is not acceptable to store plaintext versions or recovery/master keys.

The proposed `ConflictRecord` V2 shape is currently too small to retain ciphertext and should be extended only as part of future implementation if restart recovery across browser crash is required. Until then, the client may retain local encrypted envelopes directly in a separate conflict store and surface manual recovery.

## 11. Tombstones, deletion, and resurrection

Deletion changes the canonical record into a tombstone: ciphertext and live format fields are removed, version increments, deletion time and delete-base metadata are retained, and a tombstone change is appended.

A local tombstone and server tombstone both block resurrection. The client reconciliation rules are:

- A remote tombstone with a version greater than or equal to its local record version removes the local live record.
- An offline create or upsert whose base version is `null` must fail or remain pending if a server tombstone for the same record ID exists. It may not recreate the deleted record ID as version 1.
- A local deletion remains durable until the server acknowledges its delete operation or it is replaced by a newer accepted user resolution.
- A server tombstone is retained for at least 90 days after `deleted_at_ms`, or for the product-configured backup and offline-retention period if it is longer. This grace period is not a synchronization correctness window and does not permit indefinite conflict-free purging.
- Purging a tombstone is prohibited while the record may still exist in any eligible outbox, client checkpoint, backup restore, or conflict record. A future purge job must use explicit retention evidence and must never delete the only known-good backup.
- Device enrollment or restore from backup performs a full reconciliation and applies any retained or newly created tombstones before activating normal live-record operations.

A fixed 90-day minimum is the recommended v1 policy. The actual configurable retention and maximum client offline horizon remain unresolved and must be approved before purge implementation.

## 12. Interrupted pagination and deletion during synchronization

A page interruption is recoverable because the client stores the opaque `cursor` only after every page is durable. The next request resumes at the established sequence boundary; an expired cursor starts a fresh reconciliation rather than silently accepting partial state.

If a record is deleted while a download is running:

- A page captured before deletion may deliver the live encrypted record and a later page or a replay may deliver its tombstone.
- The client applies the live envelope first, then applies the higher canonical tombstone version and removes the live ciphertext.
- An out-of-order or delayed tombstone is not allowed to delete a newer accepted upsert. Version ordering is per record; the client ignores a tombstone from a version lower than its current canonical record.
- If deletion and update have the same canonical version sequence from independent operations, the database CAS result determines one canonical state. The losing mutation receives conflict metadata and cannot appear as canonical content.

## 13. Authentication and authorization failures

Sync endpoints require the existing short-lived bearer access token.

- For sync endpoints, HTTP 401 means the bearer token is missing, expired, or invalid. If refresh is rejected, remote actions stop and the durable outbox remains queued until the user signs in again.
- Device revocation immediately blocks future refreshes and new sign-ins for that device. An already-issued bearer access token remains valid until its natural expiry (configured to a maximum of 900 seconds / 15 minutes); after expiry, protected sync requests return HTTP 401. Revocation does not erase encrypted IndexedDB data already stored on that device.
- For sync endpoints, HTTP 403 means an authenticated user lacks vault access. The login endpoint also uses HTTP 403 to report a revoked device ID, distinct from incorrect account credentials.
- `404` means vault or record discovery must not leak cross-user existence; sync clients follow the same generic not-found behavior.
- `409` is a version or operation-ID conflict, not an authentication failure.
- `422` means request validation failed; the client does not rewrite or reuse an operation ID for a corrected payload until the operation is durably updated locally.
- `429` means transient rate limiting; it uses exponential backoff and the same operation ID.

An expired refresh token requires interactive reauthentication. Pending operations remain durable in the local outbox and are not considered completed.

## 14. Required backend migration changes

The following changes are required for future implementation; none are implemented here:

1. Add a per-vault immutable change-log table keyed by `(vault_id, change_seq)` with a monotonic sequence or database sequence.
2. Add an owner-scoped unique operation table keyed by `(owner_user_id, vault_id, operation_id)`, exact-payload fingerprint, server result version, and change sequence.
3. Add an index supporting changes by `(vault_id, change_seq)` and tombstone/retention queries.
4. Add atomic transaction helpers that update canonical record state, append an accepted change, and persist operation outcome together.
5. Add encrypted conflict branch storage only if the server must resume unresolved conflicts after the client loses local conflict state. The local conflict store remains sufficient for the initial implementation if restart behavior is verified on the client.
6. Add tombstone retention fields or a retention view based on `deleted_at_ms`; verify migration and backup compatibility before any purge job.
7. Replace timestamp-only reconciliation cursor semantics with an opaque sequence/snapshot cursor for sync endpoints. The existing live-record list pagination may remain for display but must not be the sync protocol.

These migrations must preserve existing vaults, records, indexes, owner foreign keys, delete retry fields, migration revision order, and backward compatibility.

## 15. Required API and test coverage

Future implementation tests belong in `services/api/tests/test_vault_sync_integration.py` and the existing web IndexedDB suites, with additional security cases under `tests/security/`.

| Case | Required verification |
|---|---|
| Owned-vault discovery | `GET /vaults` lists only the authenticated owner's vaults; cross-user vault discovery is denied and does not reveal existence |
| Resume after offline | Durable outbox and checkpoint resume after app restart; no mutation is acknowledged until server ACK is received |
| Two clients edit one live record | One base-version mutation is accepted; the second returns `409 Conflict`; both encrypted envelopes remain distinct locally and no last-write-wins path exists |
| Update/delete race | Exactly one canonical state wins; losing mutation returns conflict data and is not silently applied |
| Offline create | Stable operation ID creates one record version 1; timeout plus exact retry returns the original accepted result and no duplicate record |
| Offline update | Exact replay returns `already_applied`; change payload or operation-ID reuse returns conflict without mutation |
| Offline delete | Repeat delete is acknowledged only for the exact base/key/payload tuple and creates exactly one tombstone/change |
| Expired authentication | Expired or revoked access returns 401; pending operations remain durably queued and are retried only after refresh/relogin with the same IDs |
| Interrupted pagination | Cursor restart resumes without duplicate/missing application; an invalid/expired cursor triggers bounded fresh reconciliation |
| Duplicate retry | Create, update, and delete operations are each tested after timeout, process restart, and repeated HTTP submission |
| Stale mutation | A replay of an old base version cannot increment over a newer canonical record or overwrite a canonical ciphertext |
| Deletion during synchronization | Live page followed by higher-version tombstone removes local live content; stale upserts cannot resurrect the tombstone |
| Tombstone resurrection | Create/update from a stale local copy or stale outbox for a tombstoned record ID is rejected and does not recreate it |
| Concurrent sequence writes | Two operations for different records append ordered unique change sequences without ownership or vault leakage |
| Cursor cross-owner/vault tampering | Reusing or decoding another owner's cursor is rejected or returns no unauthorized changes |
| Conflict restart | Conflict payloads survive client restart and remain unresolved until explicit user resolution |
| Corrupt/enveloped payload | Invalid Base64, wrong format, AAD mismatch, oversized ciphertext, and extra strict-schema fields fail validation without secret echo |

Security tests must additionally verify that server logs, database rows, API responses, and test output contain no plaintext passwords, vault keys, derived keys, or master passwords.

## 16. Proposed implementation sequence

1. Add protocol schemas and operation/change tables in migration form after the existing Phase 3 migrations are verified.
2. Implement owner and vault authorization plus exact operation replay and CAS mutation helpers.
3. Implement the immutable change log and sequence cursor used by reconciliation.
4. Add batch push and pull endpoints, client checkpoint persistence, and retry scheduling.
5. Add local conflict envelopes and explicit user resolution, with no auto-merge in v1.
6. Add tombstone retention and stale-client full-reconciliation tests before any purge job.
7. Add interrupted-operation, cross-device, deletion, and authentication-expiry integration coverage.

The implementation sequence stops before synchronization code. No migration, endpoint behavior, database schema, or IndexedDB schema is changed by this milestone.

## 17. Unresolved questions

- Exact future `sync/operations` batch transaction limits and maximum encrypted payload bytes.
- Whether conflict branches are server-retained during initial implementation or remain client-only for durability.
- Maximum tombstone/client-offline horizon and whether the 90-day minimum must be configurable.
- Device-ID authentication semantics and device-enrollment requirements; these are prerequisites but are not implemented here.
- Snapshot paging support at the database/replica level, especially whether online replicas must serve a consistent sequence boundary.
- Batch partial-failure contract: decision required before browser synchronization. See §17.1.

These questions must not weaken ownership checks, exact-operation replay, per-record CAS semantics, tombstone resurrection protection, or the no-plaintext-to-server boundary.

### 17.1 Batch partial-failure contract

**Status: accepted for sync API v1.** An accepted `POST …/sync/push` batch commits its accepted operations, together with their ledger and change rows, even when other operations in the same batch are rejected. The contract below is the one the server implements and the test suite enforces.

**Contract (sync API v1):**

**Current implemented behavior (per operation, partial success):**

- Operations are evaluated in request order, each against the state left by earlier operations in the batch. Nothing is reordered.
- A business rejection (`conflict` or `not_found`) is recorded in the operation ledger and the batch continues. Accepted operations commit with the batch.
- The HTTP status is 409 when any operation is rejected, and 200 otherwise. The per-operation results are the authoritative outcome.
- An exact retry of the same batch is safe. Applied operations return `already_applied` with their original sequence. A rejected operation keeps its stored `conflict` or `not_found` status permanently, and the server never re-evaluates it. Its record fields (`record_version`, ciphertext, timestamps) in the replay response reflect the canonical record at replay time, while the stored ledger row stays unchanged. No change is written twice.
- An internal server error rolls back the entire batch, including its ledger rows. The client then retries the whole batch.
- A duplicate operation ID inside one batch rejects the whole request with 422, before any state is touched.

**Alternative considered (all-or-nothing):** reject the whole batch if any operation is rejected and commit nothing. It is simpler to reason about for other readers, but it has costs that outweigh the benefit here:

- One stale operation blocks every other operation in the batch, which increases retry churn for clients with large outboxes.
- Ledger rows for rejections would have to survive the rollback, or retries of a rejected batch could no longer be recognized as replays. That needs a second transaction for the outcome records, which is a more complex consistency boundary than the current one.

**Accepted client rules.** Every client of sync API v1 must:

1. Mark an outbox entry complete only after its own per-operation result is `applied` or `already_applied`, never on the batch-level status alone (this follows §5 of this document).
2. Treat a rejected operation as blocking any later operation in the local outbox that depends on it, rather than resending the dependent operation against state it never saw.
3. Resend the whole batch after an internal error (a 5xx response or a dropped connection), relying on exact replay for idempotency.
4. Keep batches within the 100-operation limit so that retry cost stays bounded.
5. Never resend a rejected operation ID with the same intent. A `conflict` or `not_found` result is final for that operation ID. To retry the edit, the client must first read the canonical record and create a new operation with a new ID and the current base version, as §10 requires.

**Consequences to accept:** other clients can observe an accepted operation before a rejected operation in the same batch is resolved, and a reader cannot see an atomic batch. These consequences are acceptable because every operation is independently validated against its own base version, and no accepted change is ever rolled back by a later rejection.

**Not decided here:** whether the HTTP status should stay an aggregate 409, or move to per-result statuses. The current aggregate status is kept, and changing it would be a separate API decision.
## 18. Current implementation status through Phase 6, Milestone 6.6

The earlier sections describe the original design and include proposed API and migration work. The current implementation uses the established sync API and local IndexedDB schema; Milestones 6.5–6.6 introduced no backend contract, database migration, or cryptographic behavior change.

### Device onboarding and joining

- An anonymous first device can create a local vault without creating an account. Account sign-in is optional and is used to discover vault metadata owned by that account.
- A signed-in device sees a confirmed empty state only after a successful list response. Offline, authentication, server, or malformed-response failures are reported separately and can be retried.
- Joining is an explicit action on one listed vault. The client fetches and validates full metadata for that vault ID, stores the existing metadata locally, and enters the normal locked/unlock flow. It does not create or register a vault as a side effect.
- The master password is entered only into the local unlock flow. A wrong password leaves the joined vault locked. The backend receives neither the master password nor the vault key.
- Rejoining a forgotten vault is refused if the local IndexedDB metadata for that ID has different key material. Switching away from a current local vault requires explicit confirmation and clears only the active pointer; old metadata, encrypted records, tombstones, and outbox rows remain intact.

### Retry, conflicts, deletions, and recovery

- Ordinary sync resumes from the locally persisted cursor. The coordinator commits each successfully applied page together with its cursor; an interrupted run can restart without duplicating or skipping acknowledged pages. Stable operation IDs remain in the durable outbox until acknowledged.
- Tombstones travel through the same versioned change log as live records and prevent stale upserts from resurrecting deleted IDs. Deleted data is recoverable only while the relevant local conflict/tombstone history remains available; revocation does not erase device-local data.
- Conflict actions are offered only when the current lineage and local version still match the stored conflict and no dependent outbox operation exists. The repository rechecks those conditions in the same IndexedDB transaction that resolves the conflict.
- A native-family pull conflict that depends on a pending local operation stays visible but has no resolution controls. The user must sync the local operation so the server can return a source-validated push conflict; the client does not broaden pull eligibility from the conflict alone.

### Device revocation and remaining access

Device listing and revocation are account-scoped. Revocation prevents the device from refreshing its token or signing in again under the revoked device ID. A bearer token already issued to that device remains valid until its natural expiry, at most 900 seconds (15 minutes) under the current settings. After that, protected sync requests are rejected. The UI states both this delay and the fact that encrypted local data is not erased.

The 6.6 web workflow tests use mocked transport for discovery, UI, and IndexedDB failures. API device tests use the dedicated Docker Postgres and FastAPI application; live two-device sync and concurrency coverage is reported separately in the milestone validation.