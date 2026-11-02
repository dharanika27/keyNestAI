# Milestone 3.1 Security Review

**Review date:** 2026-10-24
**Scope:** Account authentication implementation in `services/api/`, its migration and configuration, and authentication tests.
**Scope excluded:** Vault/record endpoints, family sharing, backup, synchronization, and AI assistant.

## Review Verdict

Milestone 3.1 has **0 unresolved security-review findings** after the scoped remediation.

- **Process-local rate limiting:** Retained intentionally as a single-worker Milestone 3.1 deployment restriction. Shared storage was not added because it would introduce infrastructure and dependencies outside the approved scope.
- **Argon2id hash upgrades:** Implemented and verified by focused tests.

The original process-local limiter remains a deployment limitation, not an additional unresolved code defect within the approved Milestone 3.1 scope. No critical, high, or unresolved medium/low findings remain.

## Verification Performed

The following checks were performed:

- Reviewed Argon2id password handling, JWT strategy, refresh-token lifecycle, cookie settings, rate limiting, validation models, exception handling, database models, migration, and authentication tests.
- Re-ran the API suite with a disposable verification key against the dedicated PostgreSQL endpoint after implementing rehash-on-successful-login.
- Final reviewer rerun: **15 passed in 1.68 seconds**.
- Focused rehash coverage is included in the 15-test API suite.
- Final PostgreSQL migration result: revision `0002_account_auth (head)`; `alembic check` reported no new upgrade operations.
- Verified the dedicated container exposed `localhost:55432` and was healthy.
- Reviewed the installed FastAPI Users JWT strategy: it uses HS256, verifies the configured audience, and verifies JWT expiry through PyJWT.

## Findings

### Retained: Rate-limit state is process-local

**Status:** Final status retained as an approved single-worker deployment limitation; no code remediation was added.

**File and line:** [services/api/app/rate_limit.py](services/api/app/rate_limit.py#L1-L4)

**Evidence:**

```python
limiter = Limiter(key_func=get_remote_address, storage_uri="memory://")
```

The limiter uses memory-backed counters. Each API process has independent counters and the storage does not survive restarts. A multi-worker deployment would not enforce one shared authentication budget.

**Final resolution:** Milestone 3.1 explicitly retains the single-worker deployment restriction and does not add Redis, PostgreSQL-backed limiter storage, a new service dependency, or deployment infrastructure. The limitation must be documented for operators, and any future multi-worker production deployment requires an explicitly approved shared-storage design.

`get_remote_address` remains the client key. Deployment behind a proxy still requires trusted proxy forwarding configuration; untrusted forwarding headers are not parsed by SlowAPI itself.

### Resolved: Argon2id parameter upgrades

**Status:** Final status resolved and verified by the reviewer rerun.

**File and line:** [services/api/app/auth.py](services/api/app/auth.py#L20-L43)

**Evidence:**

After successful Argon2 verification, the helper calls `check_needs_rehash()` and returns a new hash only when the stored hash is below the configured policy. Wrong-password verification still returns `(False, None)` and never generates or persists an updated hash.

FastAPI Users' login path calls `verify_and_update()` and persists the returned hash automatically through `user_db.update()` before returning the authenticated user.

**Tests:**

- Helper test verifies a weak/current-policy mismatch produces a replacement hash only after successful verification.
- Wrong-password helper verification returns no replacement hash.
- Login integration test replaces a deliberately weak stored hash in PostgreSQL and verifies the successful login persists a hash that no longer needs rehashing.
- The final reviewer rerun executed these cases as part of a **15-test passing suite** and found no rehash regression.

## Verified Controls

### Argon2id hashing and vault-master-password separation

**Evidence:**

- [services/api/app/auth.py](services/api/app/auth.py#L20-L37) constructs an Argon2id `PasswordHasher` with a 32-byte hash, 16-byte salt, memory cost 19,456 KiB, 2 passes, and parallelism 1.
- [services/api/app/auth.py](services/api/app/auth.py#L51-L55) configures password verification separately from JWT and refresh-token operations.
- Registration accepts only `email` and `password` in [services/api/app/api/auth.py](services/api/app/api/auth.py#L29-L34). Both request schemas set `extra="forbid"` through the inherited model configuration in [services/api/app/api/auth.py](services/api/app/api/auth.py#L25-L27).
- [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L53-L58) verifies the persisted hash is Argon2id.
- No vault master password, vault key, or plaintext vault data is accepted or persisted by Milestone 3.1 endpoints.

**Verdict:** Verified. No vault-master-password leakage or conflation was found in the reviewed implementation.

### JWT validation and expiry

**Evidence:**

- [services/api/app/auth.py](services/api/app/auth.py#L68-L77) creates the access-token strategy with the configured signing key, HS256, and a lifetime bounded to at most 900 seconds.
- [services/api/app/config.py](services/api/app/config.py#L41-L58) requires configuration, enforces a minimum 32-byte signing key, and rejects access lifetimes outside 1-900 seconds.
- The installed FastAPI Users JWT strategy encodes `sub` and the `fastapi-users:auth` audience, and calls PyJWT with `audience=...`, `algorithms=["HS256"]`; PyJWT validates signature, audience, expiry, and algorithm for the supported claim set.

FastAPI Users purpose claims are also separated in the installed library: access tokens use `fastapi-users:auth`, reset tokens use `fastapi-users:reset`, and verification tokens use `fastapi-users:verify`. Despite the shared signing secret, audience validation prevents purpose tokens from being accepted by the access-token strategy.

The repository's behavioral suite does not directly test wrong signature, wrong algorithm, wrong audience, missing subject, or expired access-token tokens. This is a test gap rather than evidence that validation is absent.

**Verdict:** The implementation uses verified library claim validation and no direct code-level claim-validation defect was found. Explicit token-mutation and expiry regression tests remain recommended.

### Refresh-token hashing, rotation, replay detection, and revocation

**Evidence:**

- Refresh tokens use 64-byte `token_urlsafe` entropy in [services/api/app/api/auth.py](services/api/app/api/auth.py#L60-L64).
- [services/api/app/api/auth.py](services/api/app/api/auth.py#L52-L53) stores SHA-256 only; the raw token is returned through the cookie.
- [services/api/app/api/auth.py](services/api/app/api/auth.py#L146-L175) locks the old refresh-token row and rotates it transactionally.
- [services/api/app/api/auth.py](services/api/app/api/auth.py#L176-L187) detects a revoked token with a replacement row and revokes all active sibling refresh rows for the same user.
- [services/api/app/api/auth.py](services/api/app/api/auth.py#L229-L245) logout requires a bearer-authenticated active user and revokes only that user's active refresh rows.
- [services/api/alembic/versions/0002_account_auth.py](services/api/alembic/versions/0002_account_auth.py#L35-L52) stores no raw refresh token and uses foreign-key ownership through `user_id`.

The behavioral suite verifies Argon2id registration, access-token acceptance, replay rejection, token revocation, and expiry rejection in [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L43-L116) and [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L189-L225).

**Verdict:** Verified. No single-request replay or cross-user refresh-token ownership defect was identified.

### Cookie security and endpoint authorization

**Evidence:**

- [services/api/app/api/auth.py](services/api/app/api/auth.py#L81-L102) sets the refresh cookie with `Secure`, `HttpOnly`, `SameSite=Strict`, refresh-only path, and matching secure deletion properties.
- Registration, login, refresh, and logout are explicit auth routes. `/me` and logout require FastAPI Users' active-user dependency in [services/api/app/api/auth.py](services/api/app/api/auth.py#L225-L245).
- [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L75-L79) verifies unauthenticated `/me` access is rejected.
- Logout revocation is tied to the authenticated `user.id`, not the refresh cookie, and is not tied to another user's tokens.

The refresh endpoint itself intentionally uses a refresh token instead of a bearer token. It does not accept the access token as a substitute.

**Verdict:** Verified for Milestone 3.1. No endpoint bypass or cross-user logout behavior was found.

### Rate-limit enforcement and client-IP handling

**Evidence:**

- Registration: 5/hour; login: 10/minute; refresh: 20/minute; logout: 30/minute in [services/api/app/api/auth.py](services/api/app/api/auth.py#L99-L127), [services/api/app/api/auth.py](services/api/app/api/auth.py#L129-L145), [services/api/app/api/auth.py](services/api/app/api/auth.py#L147-L175), and [services/api/app/api/auth.py](services/api/app/api/auth.py#L229-L245).
- [services/api/app/rate_limit.py](services/api/app/rate_limit.py#L1-L4) keys limits by the ASGI peer address.
- [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L229-L242) sends spoofed `X-Forwarded-For` values and verifies login still reaches the 429 state.

The medium finding above is the remaining production enforcement concern.

### Request validation, errors, and secret leakage

**Evidence:**

- [services/api/app/api/auth.py](services/api/app/api/auth.py#L29-L46) restricts authentication schemas with `extra="forbid"` and uses `SecretStr` for passwords.
- [services/api/app/main.py](services/api/app/main.py#L23-L31) returns a generic `{"detail":"Invalid request"}` validation error.
- Duplicate registration and login failures return generic messages without echoing password, refresh token, or vault-key values.
- Validation tests explicitly verify submitted vault/master-password/key values do not appear in the response text in [services/api/tests/test_auth_integration.py](services/api/tests/test_auth_integration.py#L119-L165).
- No secret-bearing fields appear in the logged application paths reviewed, and refresh tokens are hashed before database insertion.

**Verdict:** Verified for reviewed paths. No direct secret response leakage was found.

### Database ownership and isolation assumptions

**Evidence:**

- The migration creates `users` and `refresh_tokens` in [services/api/alembic/versions/0002_account_auth.py](services/api/alembic/versions/0002_account_auth.py#L20-L52).
- Refresh tokens are owned by a user UUID with cascading deletion, and replay revocation updates only rows matching that token's `user_id`.
- Logout also revokes only `refresh_tokens` matching the authenticated user's UUID.
- The dedicated PostgreSQL database is separate from the project `.env` and host configuration.

Milestone 3.1 has no vault or record endpoints. Therefore, cross-vault authorization isolation cannot be meaningfully verified until Milestones 3.2-3.3 introduce protected record ownership and vault membership.

**Verdict:** Verified for account and refresh-token ownership. Future vault endpoints still require explicit user/vault membership checks and cross-vault tests before they are approved.

## Test Coverage Assessment

Verified by this review or the existing suite:

- Argon2id persisted-password storage and verification
- Valid and invalid bearer access authentication
- Refresh-token hashing and rotation
- Refresh-token replay and sibling revocation
- Logout revocation
- Expired refresh-token rejection
- Secure cookie attributes
- Extra-field rejection and secret non-echoing
- Login rate limiting with spoofed forwarded-IP values
- Dedicated PostgreSQL persistence and migration state

Recommended additions:

- Direct JWT mutation tests for expiry, signature, audience, algorithm, and missing subject
- Concurrent refresh replay test with database transaction isolation
- Shared-storage and multi-worker rate-limit integration tests
- Refresh-token retention/purge policy and test

## Final Remediation Status

- **Process-local rate limiting:** Retained as an approved single-worker Milestone 3.1 limitation. Status: **accepted scope limitation, not deployed remediation**. No shared infrastructure or dependencies were added.
- **Argon2id rehashing:** Implemented with focused helper and PostgreSQL login coverage. Status: **resolved and verified with no regression**.

## Overall Conclusion

No critical, high, or unresolved security-review findings remain in the approved Milestone 3.1 scope. The report distinguishes the retained single-worker deployment restriction from a code finding.

The review found no evidence of plain account passwords, vault master passwords, vault keys, or refresh tokens being stored or returned by Milestone 3.1. Database ownership is isolated by user UUID for account refresh tokens.
