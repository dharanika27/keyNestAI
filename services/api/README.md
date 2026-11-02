# KeyNest AI — Backend (`services/api`)

FastAPI backend for KeyNest AI. It stores account records, encrypted vault metadata, encrypted record envelopes, and the sync change log. It never receives, stores, or derives a key capable of decrypting vault content. See `docs/architecture.md §2` (trust boundaries) and `docs/crypto-design.md §5` (zero-knowledge boundary).

**Implemented:** account registration, login, refresh, logout, and `/me` (Milestone 3.1); owner-scoped vault and legacy record endpoints, with compare-and-swap writes (Milestone 3.2); the sync change log, `POST …/sync/push`, and `GET …/sync/pull` (Phase 3.3); and request-size and per-user rate limits (Phase 3.3 hardening).

**Not implemented:** browser or mobile synchronization, retention or purge of sync history, and cross-page snapshot consistency for pull (see *Sync pull* below). The web client's IndexedDB outbox and checkpoint stores exist, but nothing in the web app calls these endpoints.

## Setup

`JWT_SIGNING_KEY` is required, must contain at least 32 bytes, and must be a random deployment-specific secret. The value in `.env.example` is only a development placeholder.

Requires Python ≥3.11. On this project's Windows dev environment, invoke the Anaconda Python directly, because the bare `python`/`python3` commands are Windows Store alias stubs:

```
"C:\Users\<you>\anaconda3\python" -m venv .venv
./.venv/Scripts/python.exe -m pip install -e ".[dev]"
```

Copy the relevant lines from the repo-root `.env.example` into a local `services/api/.env` (gitignored, never commit it):

```
ENVIRONMENT=development
DATABASE_URL=postgresql+psycopg://keynest:changeme@localhost:55432/keynest_dev
JWT_SIGNING_KEY=<random, at least 32 bytes>
```

## Local PostgreSQL

A dedicated development database in its own container, isolated from any other PostgreSQL on the machine. It uses a non-default host port (55432) so it cannot collide with a system-wide instance on 5432:

```
docker compose up -d
```

Docker Desktop must be running. This repository does not read or modify any other PostgreSQL installation.

## Running

```
./.venv/Scripts/python.exe -m alembic upgrade head     # current head: 0007_milestone_3_3
./.venv/Scripts/python.exe -m uvicorn app.main:app --reload
```

`GET /healthz` is unauthenticated. It returns `200 {"status": "ok"}` only if the database is reachable.

## API surface

All routes are under `/api/v1`. Authenticated routes require `Authorization: Bearer <access token>`.

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /auth/register` | none | Create an account with a separate account password |
| `POST /auth/login` | none | Access token in the body; refresh token in an `HttpOnly`, `Secure`, `SameSite=Strict` cookie scoped to `/auth/refresh` |
| `POST /auth/refresh` | refresh cookie | Rotate the refresh token |
| `POST /auth/logout` | bearer | Revoke all refresh tokens for the account |
| `GET /auth/me` | bearer | Current account |
| `POST /vaults`, `GET /vaults`, `GET /vaults/{vault_id}` | bearer | Create, list, and read owned vault metadata |
| `POST /vaults/{vault_id}/records` | bearer | Legacy create (version 1) |
| `GET /vaults/{vault_id}/records`, `GET /vaults/{vault_id}/records/{record_id}` | bearer | Legacy list (paged) and read |
| `PUT /vaults/{vault_id}/records/{record_id}` | bearer | Legacy update; `base_version` compare-and-swap |
| `DELETE /vaults/{vault_id}/records/{record_id}` | bearer | Legacy delete; `base_version` plus `idempotency_key` |
| `POST /vaults/{vault_id}/sync/push` | bearer | Sync push, up to 100 operations per batch |
| `GET /vaults/{vault_id}/sync/pull` | bearer | Sync pull, cursor-paged change log |

A vault or record that does not exist, or that belongs to another account, returns **404** with the same body. A request that fails body validation returns **422** with `{"detail": "Invalid request"}` and does not echo the submitted values.

## Ciphertext and request-size limits

| Limit | Value | Where enforced |
|---|---|---|
| Decoded ciphertext | 41 to 1,048,576 bytes | `validate_base64`, record and sync models |
| Encoded ciphertext (`ciphertext_b64`) | at most 1,398,104 characters | rejected before base64 decoding (Pydantic `max_length` and the decoder) |
| Sync push body | 16 MiB | ASGI middleware, `POST …/sync/push` |
| Legacy record write body | 2 MiB | ASGI middleware, `POST …/records`, `PUT` and `DELETE …/records/{id}` |
| Sync push batch | 100 operations; operation IDs unique within a batch | request model; a duplicate ID rejects the whole batch with 422 |
| Operation ID | 1 to 512 characters: printable ASCII, no spaces, no leading or trailing whitespace | request model |
| Pull `limit` | 1 to 1000 (default 100) | query validation |

The body limit is checked against `Content-Length` before the body is read. A request without `Content-Length` (for example, a chunked upload) is counted as it streams and refused once it crosses the limit. Rejected bodies are never logged or echoed.

## HTTP responses for rejected requests

- **413** `{"detail": "Request body too large"}`: the body exceeded the route's limit. No record, version, or change-log entry is written.
- **429** `{"error": "Rate limit exceeded: <limit>"}`: the caller exceeded the route's per-user budget. Nothing is written. The `Retry-After` window is not currently set in the response.
- **422** `{"detail": "Invalid request"}`: schema or validation failure, including oversized ciphertext and batches over 100 operations.
- **401**: missing or invalid access token. Unauthenticated requests do not consume any rate-limit budget.

## Rate limits

Authentication endpoints are limited per client IP: registration 5/hour, login 10/minute, refresh 20/minute, logout 30/minute.

Vault and record endpoints are limited per **authenticated user**, not per IP:

| Route | Limit | Scope |
|---|---|---|
| `POST …/sync/push` | 60/minute | per user, across all of that user's vaults |
| `GET …/sync/pull` | 120/minute | per user, across all of that user's vaults |
| `POST …/records` | 60/minute | per user, separate budget for this route |
| `PUT …/records/{id}` | 60/minute | per user, separate budget for this route |
| `DELETE …/records/{id}` | 60/minute | per user, separate budget for this route |

slowapi keys each budget by route function, so the three legacy write routes do not share one budget: a user can make up to 180 legacy write requests per minute in total. A shared write budget would need a custom counter; it is not implemented.

**Limitation:** the limiter storage is in-process memory. Each worker process keeps its own counters, so with *N* workers the effective limit is up to *N* times the configured rate. Shared storage (for example Redis) is required before running more than one worker. The same restriction applies to the authentication limits.

Limits use the ASGI peer address for authentication and the authenticated user for vault routes. Forwarded-IP headers are not parsed. Behind a proxy, configure Uvicorn's `--forwarded-allow-ips` with only trusted proxy addresses.

## Sync push

`POST /api/v1/vaults/{vault_id}/sync/push` takes `{"operations": [...]}` with 1 to 100 operations. Each operation is either `upsert` (with `ciphertext_b64`) or `delete`.

- **Results.** The response has one result per operation, in request order. Each result has a `status`: `applied`, `already_applied`, `conflict`, or `not_found`, plus the `record_version` and `change_seq` where they apply.
- **Order.** Operations are evaluated in request order. Each one sees the effects of the operations before it in the same batch. The server never reorders operations.
- **Partial success (business rejections).** Operations are independent. A rejected operation does not stop later operations. Accepted operations commit together with the batch, even when others conflict. Other clients can observe the accepted operations before the client retries the rejected ones.
- **Status code.** 200 when every operation is `applied` or `already_applied`. 409 when any operation is `conflict` or `not_found`, including replayed conflicts. The per-operation results are the source of truth in either case.
- **Ledger per operation.** Every operation ID in an accepted batch has exactly one ledger row, keyed by owner, vault, and operation ID:
  - `applied` has one change, with the same sequence and record version.
  - `conflict` and `not_found` have no change sequence and no change.
  - A replay of a stored operation returns its stored status and writes nothing. For a rejection, the record fields in the replay response are the current canonical record.
  - Reusing an operation ID with a different payload returns `conflict` and leaves the original row unchanged.
- **Idempotency.** Replaying an operation ID with the same fingerprint returns `already_applied` with the original `change_seq`, and writes nothing. Resending the same batch after a 409 is safe: applied operations return `already_applied`. A rejected operation keeps its stored `conflict` or `not_found` status and is never re-evaluated, but its record fields in the replay response reflect the canonical record at replay time.
- **Sequence exhaustion.** If a vault's sequence space is exhausted, creates, updates, and deletes are rejected with `conflict` and recorded in the ledger. The ledger row lets a retry be recognized as a replay of that rejection.
- **Internal failure.** An unexpected server error rolls back the whole batch: no record, change, or ledger row from that request is kept. The client retries the same batch, which is safe because of the ledger.
- **Change log.** Each accepted operation appends exactly one change with the next sequence number. Rejected operations write a ledger row only, never a change. Sequences are allocated under a per-vault row lock, so they are unique, contiguous, and ordered.

The partial-success contract is the implemented behavior. Whether a future version should instead make a batch all-or-nothing is an open decision; see `docs/offline-sync-design.md §17` for the options and recommendation.
- **Sequence lock.** Sync push and the legacy write routes take the same per-vault row lock, so legacy writes also appear in the change log.

## Sync pull

`GET /api/v1/vaults/{vault_id}/sync/pull?cursor=&limit=` returns change-log entries after the cursor, in ascending `change_seq` order.

- The cursor is an HMAC-signed value bound to the account and vault. It encodes the last sequence delivered. Any other account or vault, or a tampered value, gets 400.
- A cursor ahead of the vault's current sequence gets 409. A cursor below retained history gets 410. No purge job exists yet, so 410 cannot currently occur.
- Each response includes `snapshot_seq`, `cursor`, `changes`, `has_more`, and `end_of_stream`. Keep requesting pages until `end_of_stream` is true.
- **Cross-page consistency:** each page is bounded by the sequence observed when that request runs. Changes appended between pages are delivered in later pages. A page does not represent one transactional snapshot of the vault, and nothing in the API guarantees one. Clients that need a single consistent state must reconcile through the whole stream and treat `end_of_stream` as the completion marker.

## Tests

```
./.venv/Scripts/python.exe -m pytest tests/test_app.py                     # no database
./.venv/Scripts/python.exe -m pytest tests/test_sync_hardening_unit.py tests/test_record_write_hardening_unit.py   # no database
./.venv/Scripts/python.exe -m pytest                                        # full suite; requires the dev database
```

Integration tests run against the dedicated development database and fail with a real connection error when it is unreachable. They are not skipped or mocked. The "Tests" section of `docs/security-test-plan.md` maps each guarantee above to its test file.

## Known limitations

- Limiter counters are per process (see *Rate limits*).
- Cursor pagination is not a cross-page snapshot (see *Sync pull*).
- Superseded and deleted ciphertext remains in the change log. No retention or purge policy is implemented.
- The web and mobile clients do not synchronize yet.
- No Dockerfile exists for the API itself; only the development database container.
- `connect_timeout=5` on the database engine is a development-experience setting, not tuned for production load.
