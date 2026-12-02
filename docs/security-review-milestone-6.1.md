# Milestone 6.1 Security Review Remediation

**Review/remediation date:** 2026-11-02
**Scope:** Per-device identity and independent device revocation — `services/api/app/models.py` (`Device`, `RefreshToken.device_id`), `services/api/alembic/versions/0008_milestone_6_1_devices.py`, `services/api/app/api/auth.py` (`login`, `refresh`, `logout`, `GET /auth/devices`, `POST /auth/devices/{device_id}/revoke`), `apps/web/src/lib/deviceId.ts`, `apps/web/src/api/authClient.ts`.
**Scope excluded:** Vault discovery/key-recovery onboarding (Milestone 6.2+), family sharing, backup, AI assistant.

## Review Verdict

An independent review via the `keynest-security-reviewer` agent found the cross-account impersonation design, the tamper-proof refresh check, backward compatibility, and secret handling in logs/errors/responses to be sound. It found one genuine, unaddressed **Medium** race condition and one **Low/Medium** design gap, both remediated below with regression tests. One **Low** hygiene nit is accepted as a documented, non-blocking limitation. No unresolved critical or high finding remains.

## Independent Review Findings Status

### Medium: concurrent device revocation could race an in-flight refresh, leaving one unrevoked token — Resolved

The original `refresh()` checked a presented token's device status via a plain, unlocked `db.get(Device, ...)`. Under PostgreSQL READ COMMITTED, a concurrent `POST /auth/devices/{id}/revoke` request could commit its revocation in between that unlocked read and the subsequent token rotation, so `refresh()` would mint and commit a fresh, unrevoked token for a device the user had just revoked. The lazy check on that token's *next* use would still catch it, bounding the gap to one extra refresh/access-token cycle — but the gap was real, untested, and undocumented as an accepted risk.

Fix: `refresh()`'s device-status check and `_resolve_device()`'s lookup now both use `SELECT ... FOR UPDATE` on the device row, for the duration of the decision to mint a new token. This forces a concurrent revoke's own `UPDATE` on that same row to block until this transaction commits — and, critically, the revoke's subsequent bulk "revoke this device's active tokens" update then runs *after* that commit, so it correctly observes and catches the token just created. Whichever operation's lock request arrives first determines which commits first; either ordering now leaves the device and its tokens in a mutually consistent state.

Evidence:
- `services/api/app/api/auth.py`: `_resolve_device()` and the `old_token.device_id` check inside `refresh()`.
- New regression test `test_concurrent_revoke_cannot_leave_an_unrevoked_token_for_a_revoked_device` drives two real, independently synchronized PostgreSQL sessions (not a simulation) through the same lock-contention path and asserts no token is ever left with `revoked_at IS NULL` once the device is revoked. Passed 5/5 consecutive runs with no flakiness observed.
- Full backend suite: `120 passed`.

### Low/Medium: a refresh request could retarget an already-tracked session onto a different device_id — Resolved

The original design resolved the *new* rotated token's `device_id` from the request body unconditionally, even when the presented token already had a server-recorded `device_id`. A client holding a valid refresh token for device A could pass a different, already-enrolled `device_id` (device B) in the refresh body and have the rotated token silently relabeled onto device B — same-account only, no cross-account authorization impact, but it undermines the accuracy of the per-device audit trail (`last_seen_at`, "which device is this") that device listing exists to provide.

Fix: once a token chain has a server-recorded `device_id`, every rotation keeps that same `device_id` — the request's claimed value is only consulted (and only then adopted) when the chain has never been device-tracked before, preserving the one legitimate case this was meant to support (a client upgrading to start sending `device_id` without requiring a fresh login).

Evidence:
- `services/api/app/api/auth.py`: `refresh()`'s `else` branch now has two mutually exclusive paths keyed on whether `old_token.device_id is None`.
- New regression test `test_refresh_cannot_retarget_an_already_tracked_session_to_a_different_device_id`.
- Existing test `test_refresh_can_start_tracking_a_device_for_a_session_that_began_without_one` continues to pass unmodified, confirming the one legitimate adoption case still works.

## Accepted, Documented Limitation (Not Fixed)

### Low: unbounded device-row creation per account

`_resolve_device()` transparently enrolls any never-before-seen `device_id`, with no cap. An account holder's own valid session could, in principle, flood their own device list with novel UUIDs via repeated `/refresh` calls (bounded only by the existing 20/minute rate limit, not by a total cap). This has no cross-account or secret-exposure impact — it is a hygiene/audit-trail-clarity concern, not a security boundary. Accepted as out of scope for this milestone; revisit with a per-account device cap if it becomes a real product concern.

## Verification Summary

- Migration head: `0008_milestone_6_1 (head)`; `alembic downgrade -1` then `alembic upgrade head` both verified clean.
- `services/api` full suite: `120 passed` (102 pre-existing + 18 new, including both fixes' regression tests), stable across repeated runs.
- `apps/web` full suite: `313 passed, 6 skipped`, stable across two consecutive runs; `tsc -b --noEmit` clean; `oxlint` clean (pre-existing warning patterns only).
- No commit, push, or destructive database operation performed as part of this review.
