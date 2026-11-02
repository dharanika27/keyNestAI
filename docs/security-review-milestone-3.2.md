# Milestone 3.2 Security Review Remediation

**Review/Remediation date:** 2026-10-26
**Scope:** Phase 3 Milestone 3.2 vault metadata, encrypted record endpoints, migrations, validation, CAS behavior, and PostgreSQL integration tests.

## Independent Review Findings Status

### Medium: Canonical UUIDv4 validation in JSON bodies — Resolved

UUIDv4 fields now validate the raw string representation before UUID normalization in [services/api/app/api/vaults.py](../../services/api/app/api/vaults.py). Vault IDs, record IDs, and delete idempotency keys reject uppercase, hyphenless, and other noncanonical representations.

Evidence:
- Added canonical UUID validators for `CreateVaultRequest.id`, `RecordCreateRequest.id`, and `DeleteRequest.idempotency_key`.
- Added HTTP integration coverage for uppercase and hyphenless UUID request-body IDs.
- Focused suite: `5 passed in 1.60s`.

### Medium: Strict integer validation — Resolved

JSON integer fields use `StrictInt` with signed-BIGINT and positive bounds. `format_version` remains a strict literal `1`. Direct validation rejects booleans and numeric strings.

Evidence:
- `base_version`, timestamps, and related integer request fields reject `true`, `False`, and numeric strings.
- Updated HTTP integration coverage rejects boolean-like, numeric-string, negative, and out-of-range values.
- Full suite: `20 passed in 3.11s`.

### Medium: Vault creation was read-then-insert — Resolved

Vault creation now uses `INSERT ... ON CONFLICT DO NOTHING RETURNING` in [services/api/app/api/vaults.py](../../services/api/app/api/vaults.py). Concurrent same-ID attempts produce one successful insert and conflict responses for losers without an uncaught database exception.

Evidence:
- Independent PostgreSQL session integration coverage uses separate async SQLAlchemy sessions and `ON CONFLICT ... RETURNING`.
- Full suite: `20 passed in 3.11s`.

### Low/Medium: Record owner could differ from vault owner — Resolved

A composite foreign key now requires `(vault_id, owner_user_id)` in `vault_records` to match `(vault_id, owner_user_id)` in `vaults`. This is stronger than independent foreign keys and is database-enforced.

Evidence:
- Additive migrations `0005_milestone_3_2` and `0006_milestone_3_2`.
- Migration head: `0006_milestone_3_2`.
- `alembic check`: no new upgrade operations detected.
- PostgreSQL integration test attempts a mismatched owner insert and verifies `IntegrityError`.
- Composite foreign key and unique vault-owner constraint remain after migration cleanup.

### Low: Pagination cursor validation — Resolved

Cursor decoding now requires canonical padded RFC 4648 Base64, an exact `timestamp|uuidv4` structure, a non-negative timestamp, a signed-BIGINT timestamp, and a canonical UUIDv4. Page size is parsed explicitly, bounded to `1..100`, and stable ordering remains `updated_at_ms ASC, record_id ASC`.

Evidence:
- HTTP integration coverage rejects malformed Base64, negative timestamps, invalid UUIDs, and page sizes outside the bound.
- Valid page-size `10` remains accepted.

## Medium: Maximum signed-BIGINT delete version — Resolved

The delete endpoint now rejects `base_version >= 9223372036854775807` before PostgreSQL arithmetic or update execution and returns the existing generic `409 {"detail":"Record conflict"}` response.

Evidence:
- Added a regression test that persists an active record at version `9223372036854775807`, sends a delete at that boundary, and verifies the generic 409 plus unchanged active database state.
- Focused remediation suite: `4 passed, 5 deselected in 5.22s`.

## Additional Verification

- Encrypted record create/update/delete remain owner-scoped and use PostgreSQL atomic conditions/transactions.
- Delete retries require matching persisted `delete_base_version` and `delete_idempotency_key`.
- Cross-user list/read/create/update/delete coverage was added.
- Update/delete races and tombstone resurrection were covered by the focused integration suite.
- Ciphertext remains `BYTEA`; no plaintext vault secret fields were added.
- Request validation uses the existing generic validation response: `{"detail":"Invalid request"}`.
- Strict integer handling includes `base_version`, timestamps, `format_version`, and explicit bounded pagination.

## Additional Deterministic Coverage

- A real API uvicorn process was started, stopped, and restarted on a temporary loopback port; the second process retrieved the same persisted vault and encrypted record through JWT-authenticated routes.
- Concurrent update tests use independent SQLAlchemy sessions and an explicit asyncio barrier; exactly one CAS row update succeeds and stale base versions return generic conflicts.
- Update-versus-delete tests use independent sessions and an explicit barrier; exactly one conditionally scoped write succeeds, tombstones are never recreated by stale updates, and final database state is asserted.

## Unresolved/Not Tested

- The Milestone 3.1 process-local, memory-backed rate limiter remains intentionally unchanged as a documented single-worker limitation.

## Verification Summary

- Migration head: `0006_milestone_3_2 (head)`
- `alembic check`: `No new upgrade operations detected`
- Focused remediation suite: `4 passed, 5 deselected in 5.22s`
- Maximum signed-BIGINT boundary: `1 passed in 0.45s`
- API restart regression: `1 passed in 5.01s`
- Full API suite: `24 passed in 8.17s`
- Python compilation: `compileall app tests` completed with no errors
- `alembic current`: `0006_milestone_3_2 (head)`
- `alembic check`: `No new upgrade operations detected`
- Dedicated PostgreSQL instance: Compose container only, port `55432`
- No downgrade, destructive database operation, commit, or push performed.
