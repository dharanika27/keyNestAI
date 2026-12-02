# KeyNest AI — Security Test Plan

Maps CLAUDE.md §13 testing requirements to concrete test locations per phase. Updated as each phase lands; this revision covers Phase 1 scope in detail and lists later phases as planned.

## Phase 1 — crypto module & local vault (this milestone)

Location: `packages/shared/src/crypto/__tests__/`

| Test | Verifies |
|---|---|
| Encrypt → decrypt round trip | Correct plaintext recovered for valid key/nonce/AAD |
| Decrypt with wrong Vault Key | Fails closed (throws), no partial plaintext returned |
| Decrypt with wrong master password (KDF→MK mismatch) | Unwrap of VK fails closed |
| Tampered ciphertext (single bit flip) | AEAD authentication fails, decrypt rejected |
| Tampered AAD (record_id swapped) | AEAD authentication fails — proves AAD binding works |
| Nonce uniqueness | Repeated encrypt calls never produce identical nonces (statistical check over N calls) |
| Unsupported `format_version` on decrypt | Fails closed with explicit version error, not silent misparse |
| Argon2id parameter round trip | Stored salt/params reproduce the same MK deterministically |
| Key wrapping/unwrapping (VK under MK) | Wrap→unwrap returns the original VK bytes exactly |
| Key clearing (`memzero`) invoked | Best-effort zeroing call occurs after key use (documented limitation, not a memory-forensics guarantee) |

Run via `npm test` in `packages/shared` (Vitest). Results reported in the Phase 1 completion report with actual pass/fail counts — not asserted without execution.

## Phase 2 — Web application

Location: `apps/web/src/storage/__tests__/`, `apps/web/src/__tests__/`.

| Test | Verifies |
|---|---|
| `IndexedDbVaultRepository` metadata/record round trip | Correct storage/retrieval shape against a real (fake-indexeddb-backed) IndexedDB engine, not a mock of our own code |
| `saveRecordIfVersionMatches` create/update/conflict semantics | Same CAS contract as the in-memory reference repository, re-verified against IndexedDB specifically |
| Two separate repository connections racing a CAS write (simulating two browser tabs) | Exactly one writer wins — the atomicity contract required by `packages/shared/src/vault/repository.ts`'s JSDoc holds for the real IndexedDB adapter, not only the in-memory one |
| Full workflow: create vault → add → view/reveal → edit → delete (confirmed) → lock → wrong password rejected → correct password unlocks with data intact | End-to-end local vault workflow through the actual React UI (`@testing-library/react` + `user-event`), not a mocked view layer |
| Search by title/username/category | `searchRecords` wired correctly through the dashboard UI |
| Clipboard clear on unmount / clipboard-contents-changed / normal timer path | `RevealablePasswordField`'s best-effort clear fires immediately on teardown (not only on the scheduled timer), and never clears a clipboard holding something else |
| Inactivity lock — periodic poll with no activity / activity events extend the session | `VaultContext`'s UI wiring actually flips the rendered screen to `UnlockScreen` against the real default timeout (via fake timers), not just `VaultSession`'s internal state |
| App restart — unmount and remount against a vault already in IndexedDB | The cold-start `'locked'` path (CLAUDE.md §6's offline-reopen requirement) always re-requires the master password and never auto-unlocks; data added before the simulated restart is intact after re-unlocking |
| Startup `IndexedDB.getVaultMetadata` failure → error screen → retry | A rejected startup read surfaces a visible error state instead of an unending loading spinner, and retry recovers once the underlying failure clears |

Run via `npm test` in `apps/web` (Vitest + jsdom). `npx tsc -b --noEmit`, `npx vite build`, and `npx oxlint` are also run and must pass.

## Phase 3.3 Milestone 3 — IndexedDB sync foundation

Location: `apps/web/src/storage/__tests__/indexedDbRepository.test.ts`.

| Test | Verifies |
|---|---|
| Existing V1 database upgrade | V1 vault metadata and encrypted records remain readable after creating the V2 stores |
| Outbox persistence and stable IDs | Mutations queue stable operation IDs and encrypted envelopes without key or password fields |
| Conditional write rollback | CAS mismatch and stale delete leave records, outboxes, and tombstones unchanged |
| Delete foundation | Delete mutations create a tombstone and delete outbox entry atomically with the record removal |
| Offline operation isolation | Repository mutations make no network calls and remain usable without authentication |

**Known gaps, not yet covered:** no automated accessibility audit (e.g. axe) — accessibility was addressed via semantic HTML/ARIA/Radix primitives during implementation but not independently verified by a tool; no real-browser manual verification was performed (no browser-automation tool was available in this environment — see the Phase 2 completion report); no "network disabled" explicit test, though the app has no network calls to disable (IndexedDB-only persistence, consistent with offline-first design).

## Phase 3 — Backend

### Milestone 3.1 — Account authentication

Location: `services/api/tests/test_auth_integration.py` (requires the dedicated Compose PostgreSQL database).

| Test | Verifies |
|---|---|
| Registration and login | User persists in PostgreSQL; account password is stored as an Argon2id hash |
| Protected `/me` route | Valid short-lived bearer access token is accepted; unauthenticated access is rejected |
| Refresh rotation and replay | Refresh succeeds and rotates the cookie; only SHA-256 hashes are stored; replay of the old token fails and revokes all active refresh tokens for that account |
| Logout revocation | Authenticated logout revokes active refresh tokens and clears the refresh cookie |
| Strict input schemas | Extra fields, including vault key/master-password fields, are rejected without echoing submitted values |
| Login rate limit | Repeated invalid attempts receive HTTP 429 at 10 requests/minute per client IP; untrusted `X-Forwarded-For` values do not change the ASGI peer IP key |

Rate limits also configured: registration 5/hour/IP, refresh 20/minute/IP, logout 30/minute/IP. They use `slowapi` in-memory storage and are not shared between worker processes.

### Milestone 3.2 — Vault metadata and legacy record endpoints (implemented)

Location: `services/api/tests/test_vault_discovery_integration.py`, `test_vault_records_integration.py`. These require the dedicated development PostgreSQL database.

| Test | Verifies |
|---|---|
| `test_vault_discovery_isolated_between_two_users` | Each account lists only its own vaults |
| `test_vault_record_crud_owner_scope_validation_persistence` | Create, read, update, and delete are owner-scoped; validation is enforced |
| `test_concurrent_updates_use_independent_sessions_and_final_cas_state` | Concurrent `PUT`s with the same `base_version` produce one winner; the final row matches it |
| `test_update_delete_race_uses_independent_sessions_and_preserves_final_state` | An update racing a delete leaves one canonical state |
| `test_delete_rejects_maximum_signed_bigint_version` | The delete path cannot overflow the version counter |
| `test_api_process_restart_persists_vault_and_record` | A separately started API process reads the committed vault and record |

### Milestone 3.3 — Sync change log, push and pull, and request hardening (implemented)

Locations: `test_sync_data_model_integration.py`, `test_vault_sync_push_integration.py`, `test_vault_sync_pull_integration.py`, `test_legacy_sync_changelog_integration.py`, `test_sync_same_batch_integration.py`, `test_sync_hardening_unit.py`, `test_sync_hardening_integration.py`, `test_record_write_hardening_unit.py`, `test_record_write_hardening_integration.py`.

| Test file | Verifies |
|---|---|
| `test_sync_data_model_integration.py` | Operation replay is unique and fingerprint-scoped; change sequences are unique per vault; vault deletion cascades sync rows |
| `test_vault_sync_push_integration.py` | Duplicate create retry; fingerprint mismatch returns conflict; stale CAS and delete retry; cross-user isolation; the 100-operation batch cap; unknown fields rejected; not-found and transaction state |
| `test_vault_sync_pull_integration.py` | Multi-page pull with duplicate reads and an empty stream; a write between pages appears in a later page; tombstones returned; plaintext fields excluded; invalid, cross-user, and future cursors rejected; a retention-gap cursor returns 410 without deleting history |
| `test_legacy_sync_changelog_integration.py` | Legacy create, update, and delete appear in pull; a rejected legacy write writes no change; a forced change-log failure rolls back the canonical write; concurrent legacy and push writes allocate unique, contiguous sequences |
| `test_sync_same_batch_integration.py` | Multiple operations on one record in one push batch: create→update→update chains versions; a stale update after an update conflicts without a change; a second create of an existing ID conflicts; a repeated delete after a tombstone conflicts; an update before a create is `not_found` and is not reordered; a replay after later updates returns the original result; duplicate operation IDs in one batch reject the whole batch with 422; conflicts do not block later operations or leave sequence gaps; mixed batches keep per-record versions and contiguous sequences. Every test asserts the exact ledger row set and status for its operations, and checks the log invariants below. Rejection ledger rows are checked field by field (record version, base version, result fields, completion time); replays of a rejection keep the stored status, report current canonical fields, and leave the row unchanged. Also: an identical batch retried after a 409 returns stored outcomes with no new changes; reusing an applied operation ID with another payload conflicts and leaves its row unchanged; an internal failure mid-batch rolls back the whole batch; creates, updates, and deletes rejected by sequence exhaustion return `conflict` and are recorded in the ledger |
| `test_sync_hardening_unit.py`, `test_record_write_hardening_unit.py` | Oversized encoded ciphertext is rejected before base64 decoding; decoded ciphertext one byte over the limit is rejected; a batch of 101 is rejected and 100 accepted; the body-size middleware refuses declared and streamed oversized bodies on the sync and legacy write routes; bodies are not logged or echoed |
| `test_sync_hardening_integration.py` | Push bodies over 16 MiB return 413 with no change written; oversized encoded or decoded ciphertext and oversized batches are rejected without echo; push and pull rate limits return 429 per user, unaffected users keep their budget, and unauthenticated calls do not consume it |
| `test_record_write_hardening_integration.py` | Legacy create, update, and delete over 2 MiB return 413, including streamed bodies, and write nothing; each legacy write route has its own per-user 429 budget; rejected writes leave versions and the change log unchanged; unauthenticated writes return 401 and consume no budget; cross-user writes return 404 and do not mutate |

**Invariants checked after every same-batch push** (`assert_log_consistent` in `test_sync_same_batch_integration.py`):

- Change sequences are exactly `1..N`, with no gaps or duplicates, and `VaultSyncState.last_change_seq` equals `N`.
- Every `applied` ledger row has exactly one change with the same operation ID, sequence, and record version. Every change has an `applied` ledger row.
- Rejected and `not_found` ledger rows have no change sequence.
- For each record, the canonical version and tombstone state match its latest change.

**Not yet covered by executed tests:** browser outbox and checkpoint behavior, offline client retry, conflict restart in the client, and `tests/security/` cross-tenant suites. These are required before synchronization is promoted to implementation.

## Phase 4 — Mobile (planned)
Biometric enrollment/removal/lockout/fallback per `docs/biometric-unlock-design.md §8`; secure-storage failure simulation; Android/iOS platform-specific key-storage verification.

## Phase 5 — Backup (planned)
Corrupted/truncated/modified/incompatible-version backup handling; clean-install restore; second-device restore; retention-policy enforcement (never deleting the last known-good backup pre-verification).

## Phase 3.3 — Milestone 4 — Sync protocol contract (partially implemented)

The server side of the protocol is implemented and covered by the Milestone 3.3 tests above. The table below lists every case from `docs/offline-sync-design.md §15`. Cases that the server tests already exercise are noted; the rest are not yet implemented. Location: `docs/offline-sync-design.md`; client-side coverage belongs in the web outbox and checkpoint suites, and cross-tenant coverage in `tests/security/`, which does not exist yet.

| Test | Verifies |
|---|---|
| Owned-vault discovery and resume | One authenticated user sees only owned vaults; persisted outbox/checkpoint resume after app restart without re-uploading acknowledged mutations |
| Two clients editing the same record | One `base_version` wins canonically; the stale encrypted envelope is returned as conflict data and remains preserved locally; no timestamp-based last-write-wins |
| Offline create/update/delete | Every mutation has a stable operation ID; restart and offline recovery preserve it until an acknowledged server result |
| Duplicate create/update/delete retry | Exact replay does not duplicate records, append duplicate changes, increment versions twice, or recreate a deleted ID |
| Stale mutation replay | A payload based on an old version cannot overwrite a newer canonical encrypted envelope or tombstone |
| Expired authentication | 401 stops sync, pending operations remain durable, and retry uses a refreshed or newly authenticated session with the same operation IDs |
| Interrupted pagination | An interrupted change page resumes from a durable opaque cursor without duplicate/missing changes; invalid or cross-owner cursors fail closed |
| Deletion during synchronization | A live record delivered before deletion is later removed by a higher-version tombstone; stale upserts cannot resurrect it |
| Tombstone retention and purge | Tombstones remain recoverable for the configured grace period and cannot be purged while eligible clients, backups, or conflicts still require them |
| Conflict restart | Encrypted local/remote conflict versions survive browser or app restart and remain unresolved until explicit user resolution |
| Cross-owner cursor and operation tampering | Operation and cursor reuse across users, vaults, or altered payloads cannot read or mutate another owner's state |
| Secret-boundary inspection | Sync requests, logs, database rows, test fixtures, and responses contain no plaintext password, master password, derived key, vault key, or recovery key |

Server-side coverage that exists today:

- Owned-vault discovery: `test_vault_discovery_integration.py`.
- Duplicate create, update, and delete retry, and stale mutation replay: `test_vault_sync_push_integration.py`, `test_sync_same_batch_integration.py`, `test_sync_data_model_integration.py`.
- Two clients editing one record: the stale-CAS push tests and `test_legacy_sync_changelog_integration.py`.
- Interrupted pagination and cursor tampering: `test_vault_sync_pull_integration.py`.
- Deletion during synchronization (tombstone in pull): `test_sync_pull_tombstone_and_plaintext_field_exclusion`.
- Secret-boundary inspection of the response shape: pull and push tests check that only encrypted-envelope fields are returned.

Not covered by any executed test: offline client create, update, and delete; expired-authentication retry on the client; client conflict restart; tombstone purge (no purge exists); and the cross-tenant `tests/security/` suite.

The contract must be implemented and tested before this milestone is promoted from design to synchronization implementation. See `docs/offline-sync-design.md §§6-17` for pagination analysis, reconciliation selection, API contracts, migration requirements, and unresolved decisions.

## Phase 6 — Cross-device sync (Milestones 6.5–6.7 complete)

Milestone 6.5 reviewed source-specific push and pull conflict eligibility, source/version validation, transactional stale-conflict checks, dependent-outbox safeguards, all three resolution strategies, fresh record ID and nonce for keep-both, and the existing publication epoch protections. Regression tests and two-device live race cases passed. The native-family pull-conflict limitation remains deliberately constrained: while a related operation is pending, the conflict stays visible without resolution actions; the user must resolve the source-validated push conflict or retry the pending operation first. Eligibility was not broadened without remote-source evidence.

Milestone 6.6 completes the end-user onboarding and recovery paths: explicit vault discovery and join, password validation, retryable unavailable-vault handling, confirmation before switching, preservation of prior IndexedDB records/tombstones/outbox, restartable initial sync, visible safe conflict handling, and device listing/revocation messaging. Joining does not create a vault automatically. Switching changes the active pointer only; it does not erase the previous local vault.

Milestone 6.7 completed a full security review and cross-device lifecycle validation. The review found and resolved the conflict, stale remote, duplicate-ID/vault, orphaned-conflict, stale pull history, delete/delete retry-loop, device-scoped logout, vault-join key-material, metadata-validation, and duplicate-vault-create issues recorded in docs/security-review-phase-6.md. No critical data-loss, authorization, or conflict-resolution finding remains open.

Executed validation:

- Backend pytest: 123 passed against the dedicated Docker PostgreSQL database.
- Shared sync tests: 7 files, 103 passed.
- Web unit/integration suite, with its opt-in live E2E files excluded from this invocation: 35 files passed and 2 skipped; 353 tests passed and 30 skipped. The two E2E files were run separately against the live API.
- Live API/Postgres E2E: 30 named cases passed across groups (10 cross-device lifecycle cases and 20 live API cases), including eight race cases each repeated three times (24 race iterations). These used real HTTP requests, the API process, and the dedicated Docker Postgres container. The server was restarted between rate-limited groups; the database was retained.
- Focused 6.5 conflict regressions: 112 passed. Focused 6.6 web onboarding/auth/device workflows: 40 passed. Device API/Postgres integration: 20 passed, including access-token expiry and refresh rejection; these are API integration tests, not live HTTP E2E.
- Web and shared TypeScript typechecks passed. The web production build passed. Lint exited successfully with 10 warnings and no errors. The production bundle emitted Vite's large-chunk warning.
- No migration was added while completing 6.5–6.7. Existing migration head 0008_milestone_6_1 was present in the dedicated database; no new migration validation was required.

Known limitations: a revoked device's already-issued stateless access token remains usable until expiry (at most 900 seconds); revocation blocks refresh and subsequent login but cannot erase local encrypted data. A client-chosen device ID is not a credential, so a person with the account password can enroll a new device. Device enrollment has no per-account cap, and concurrent first enrollment for the same ID can fail. A native-family pull conflict remains without direct resolution controls while its dependent operation is pending; all stored local data remains preserved. The in-memory rate limiter requires live race tests to run in groups with API restarts. Automated browser UI tests use jsdom; no manual browser accessibility audit was run.
## Phase 7 — Family sharing (planned)
Unauthorized access by non-members; post-revocation access denial; concurrent membership-change conflict handling; correct re-encryption after key rotation.

## Phase 8 — AI assistant (planned)
Prompt injection; unauthorized tool invocation; cross-user metadata leakage; secret-exfiltration attempts; malformed tool-output handling; verification that disabling `services/ai` does not affect core vault operations.

## Phase 9 — Hardening (planned)
Full suite re-run; dependency vulnerability scan; privacy/data-retention review; documented-limitations review; independent security review before any production-readiness claim (CLAUDE.md §17).

## Engineering rules applied throughout
No test is skipped or disabled to make a build pass without a documented resolution in the relevant phase's completion report. Every fixed bug gets a regression test. All test data is synthetic — no real credentials in any fixture or committed test output.
