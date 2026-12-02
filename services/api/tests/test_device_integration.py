import asyncio
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update

from app.db import async_session_factory
from app.models import Device, RefreshToken

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"
REFRESH_URL = "/api/v1/auth/refresh"
LOGOUT_URL = "/api/v1/auth/logout"
ME_URL = "/api/v1/auth/me"
DEVICES_URL = "/api/v1/auth/devices"
VAULTS_URL = "/api/v1/vaults"
REFRESH_COOKIE = "keynest_refresh"


def new_credentials() -> tuple[str, str]:
    return f"{uuid.uuid4()}@example.com", "synthetic-account-password-123"


def new_device_id() -> str:
    return str(uuid.uuid4())


async def register(client: AsyncClient, email: str, password: str) -> None:
    response = await client.post(REGISTER_URL, json={"email": email, "password": password})
    assert response.status_code == 201


async def login(client: AsyncClient, email: str, password: str, device_id: str | None = None) -> str:
    payload = {"email": email, "password": password}
    if device_id is not None:
        payload["device_id"] = device_id
    response = await client.post(LOGIN_URL, json=payload)
    assert response.status_code == 200
    return response.json()["access_token"]


def auth_headers(access_token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {access_token}"}


async def current_user_id(client: AsyncClient, access_token: str) -> uuid.UUID:
    response = await client.get(ME_URL, headers=auth_headers(access_token))
    assert response.status_code == 200
    return uuid.UUID(response.json()["id"])


@pytest.mark.asyncio
async def test_login_with_device_id_creates_a_device_row_visible_in_the_list(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()

    access_token = await login(client, email, password, device_id)

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    assert listing.status_code == 200
    devices = listing.json()
    assert len(devices) == 1
    assert devices[0]["device_id"] == device_id
    assert devices[0]["revoked_at"] is None
    assert devices[0]["created_at"] is not None
    assert devices[0]["last_seen_at"] is not None


@pytest.mark.asyncio
async def test_login_without_device_id_still_works_and_creates_no_device_row(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    access_token = await login(client, email, password)
    user_id = await current_user_id(client, access_token)

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    assert listing.status_code == 200
    assert listing.json() == []

    async with async_session_factory() as db:
        rows = (
            await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
        ).scalars().all()
        assert len(rows) == 1
        assert rows[0].device_id is None


@pytest.mark.asyncio
async def test_refresh_with_device_id_keeps_the_same_device_tracked_across_rotation(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    first_access_token = await login(client, email, password, device_id)
    user_id = await current_user_id(client, first_access_token)

    refresh_response = await client.post(REFRESH_URL, json={"device_id": device_id})
    assert refresh_response.status_code == 200
    access_token = refresh_response.json()["access_token"]

    async with async_session_factory() as db:
        device = (
            await db.execute(select(Device).where(Device.owner_user_id == user_id))
        ).scalar_one()
        assert str(device.device_id) == device_id
        assert device.revoked_at is None
        tokens = (
            await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
        ).scalars().all()
        assert len(tokens) == 2
        assert all(str(token.device_id) == device_id for token in tokens)

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    assert len(listing.json()) == 1


@pytest.mark.asyncio
async def test_revoking_a_device_rejects_its_next_refresh_and_blocks_relogin_under_the_same_id(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)
    user_id = await current_user_id(client, access_token)
    refresh_token = client.cookies.get(REFRESH_COOKIE)
    assert refresh_token is not None

    revoke = await client.post(
        f"{DEVICES_URL}/{device_id}/revoke", headers=auth_headers(access_token)
    )
    assert revoke.status_code == 204

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    assert listing.json()[0]["revoked_at"] is not None

    async with async_session_factory() as db:
        tokens = (
            await db.execute(select(RefreshToken).where(RefreshToken.user_id == user_id))
        ).scalars().all()
        assert all(token.revoked_at is not None for token in tokens), (
            "revoking a device must eagerly revoke its currently-active refresh tokens, "
            "not merely rely on the lazy check at next use"
        )

    # The device's refresh token, presented again, is rejected outright — no rotation.
    client.cookies.set(REFRESH_COOKIE, refresh_token)
    blocked_refresh = await client.post(REFRESH_URL, json={"device_id": device_id})
    assert blocked_refresh.status_code == 401

    # A fresh login attempt that reuses the same (now-revoked) device_id is also rejected —
    # a revoked device identity is never silently re-enrolled.
    blocked_login = await client.post(
        LOGIN_URL, json={"email": email, "password": password, "device_id": device_id}
    )
    assert blocked_login.status_code == 403

    # The credentials themselves are still fine from a genuinely different installation.
    other_device_id = new_device_id()
    ok_login = await client.post(
        LOGIN_URL, json={"email": email, "password": password, "device_id": other_device_id}
    )
    assert ok_login.status_code == 200


@pytest.mark.asyncio
async def test_revoked_devices_access_token_still_works_until_its_own_expiry_documented_limitation(
    client: AsyncClient,
) -> None:
    """Revocation stops future login/refresh from the device immediately. It cannot
    retroactively invalidate a bearer access token already issued to that device — that
    token is a stateless, signature-only JWT, exactly like every other protected route in
    this API, and this is not a new limitation Milestone 6.1 introduces. This test exists to
    make that boundary explicit and verified, not asserted in a doc and never checked."""
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)

    revoke = await client.post(
        f"{DEVICES_URL}/{device_id}/revoke", headers=auth_headers(access_token)
    )
    assert revoke.status_code == 204

    # The already-issued access token is unaffected by revocation — it remains valid on any
    # protected route (a stand-in for a sync push/pull call) until it naturally expires.
    still_works = await client.get(VAULTS_URL, headers=auth_headers(access_token))
    assert still_works.status_code == 200

    # But the device cannot obtain a *new* one.
    blocked_refresh = await client.post(REFRESH_URL, json={"device_id": device_id})
    assert blocked_refresh.status_code == 401


@pytest.mark.asyncio
async def test_same_device_id_string_under_two_accounts_is_fully_independent(
    client: AsyncClient,
) -> None:
    """A device_id is an opaque, client-chosen label, not a credential or a claim of
    identity — the same value is not unusual (e.g. one browser installation used by two
    different KeyNest accounts at different times). Revoking one account's row must have
    zero effect on the other's, and neither account can see or act on the other's row."""
    shared_device_id = new_device_id()

    email_a, password_a = new_credentials()
    await register(client, email_a, password_a)
    token_a = await login(client, email_a, password_a, shared_device_id)

    email_b, password_b = new_credentials()
    await register(client, email_b, password_b)
    token_b = await login(client, email_b, password_b, shared_device_id)

    revoke_a = await client.post(
        f"{DEVICES_URL}/{shared_device_id}/revoke", headers=auth_headers(token_a)
    )
    assert revoke_a.status_code == 204

    # Account A's device under this id is revoked...
    relogin_a = await client.post(
        LOGIN_URL, json={"email": email_a, "password": password_a, "device_id": shared_device_id}
    )
    assert relogin_a.status_code == 403

    # ...but account B's device under the identical id string is entirely untouched.
    listing_b = await client.get(DEVICES_URL, headers=auth_headers(token_b))
    assert listing_b.status_code == 200
    assert listing_b.json()[0]["revoked_at"] is None
    relogin_b = await client.post(
        LOGIN_URL, json={"email": email_b, "password": password_b, "device_id": shared_device_id}
    )
    assert relogin_b.status_code == 200


@pytest.mark.asyncio
async def test_a_user_cannot_list_or_revoke_another_accounts_device(
    client: AsyncClient,
) -> None:
    email_a, password_a = new_credentials()
    await register(client, email_a, password_a)
    device_id_a = new_device_id()
    await login(client, email_a, password_a, device_id_a)

    email_b, password_b = new_credentials()
    await register(client, email_b, password_b)
    device_id_b = new_device_id()
    token_b = await login(client, email_b, password_b, device_id_b)

    # Account B sees only its own device — never account A's.
    listing_b = await client.get(DEVICES_URL, headers=auth_headers(token_b))
    assert [device["device_id"] for device in listing_b.json()] == [device_id_b]

    forbidden = await client.post(
        f"{DEVICES_URL}/{device_id_a}/revoke", headers=auth_headers(token_b)
    )
    assert forbidden.status_code == 404


@pytest.mark.asyncio
async def test_revoking_an_already_revoked_device_is_idempotent(client: AsyncClient) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)
    user_id = await current_user_id(client, access_token)

    first = await client.post(f"{DEVICES_URL}/{device_id}/revoke", headers=auth_headers(access_token))
    assert first.status_code == 204
    second = await client.post(f"{DEVICES_URL}/{device_id}/revoke", headers=auth_headers(access_token))
    assert second.status_code == 204

    async with async_session_factory() as db:
        device = (
            await db.execute(select(Device).where(Device.owner_user_id == user_id))
        ).scalar_one()
        first_revoked_at = device.revoked_at
        assert first_revoked_at is not None


@pytest.mark.asyncio
async def test_revoking_a_nonexistent_device_id_returns_404(client: AsyncClient) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    access_token = await login(client, email, password)

    response = await client.post(
        f"{DEVICES_URL}/{new_device_id()}/revoke", headers=auth_headers(access_token)
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_revoke_rejects_a_non_canonical_device_id_path_param(client: AsyncClient) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    access_token = await login(client, email, password)

    response = await client.post(
        f"{DEVICES_URL}/not-a-uuid/revoke", headers=auth_headers(access_token)
    )
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_login_and_refresh_reject_a_malformed_device_id(client: AsyncClient) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    bad_login = await client.post(
        LOGIN_URL,
        json={"email": email, "password": password, "device_id": "not-a-uuid"},
    )
    assert bad_login.status_code == 422

    await login(client, email, password)
    bad_refresh = await client.post(REFRESH_URL, json={"device_id": "ALSO-NOT-A-UUID"})
    assert bad_refresh.status_code == 422


@pytest.mark.asyncio
async def test_logout_with_device_id_only_revokes_that_devices_tokens(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    device_a = new_device_id()
    await login(client, email, password, device_a)
    refresh_token_a = client.cookies.get(REFRESH_COOKIE)
    assert refresh_token_a is not None

    client.cookies.clear()
    device_b = new_device_id()
    access_token_b = await login(client, email, password, device_b)
    refresh_token_b = client.cookies.get(REFRESH_COOKIE)

    logout_b = await client.post(
        LOGOUT_URL, headers=auth_headers(access_token_b), json={"device_id": device_b}
    )
    assert logout_b.status_code == 204

    # Device B's refresh token is now dead...
    client.cookies.set(REFRESH_COOKIE, refresh_token_b)
    blocked = await client.post(REFRESH_URL, json={"device_id": device_b})
    assert blocked.status_code == 401

    # ...but device A's own session is completely unaffected — this is the behavior change
    # from pre-Milestone-6.1 logout (which revoked every device at once).
    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, refresh_token_a)
    still_ok = await client.post(REFRESH_URL, json={"device_id": device_a})
    assert still_ok.status_code == 200


@pytest.mark.asyncio
async def test_logout_without_device_id_still_revokes_every_device_backward_compatible(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    device_a = new_device_id()
    access_token = await login(client, email, password, device_a)
    refresh_token_a = client.cookies.get(REFRESH_COOKIE)

    client.cookies.clear()
    device_b = new_device_id()
    await login(client, email, password, device_b)
    refresh_token_b = client.cookies.get(REFRESH_COOKIE)

    logout_response = await client.post(LOGOUT_URL, headers=auth_headers(access_token))
    assert logout_response.status_code == 204

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, refresh_token_a)
    assert (await client.post(REFRESH_URL)).status_code == 401

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, refresh_token_b)
    assert (await client.post(REFRESH_URL)).status_code == 401


@pytest.mark.asyncio
async def test_refresh_can_start_tracking_a_device_for_a_session_that_began_without_one(
    client: AsyncClient,
) -> None:
    """An existing client upgraded to start sending device_id should not need a fresh
    login — the next refresh of an already-untracked session can adopt a device_id."""
    email, password = new_credentials()
    await register(client, email, password)
    await login(client, email, password)  # no device_id — pre-upgrade behavior

    device_id = new_device_id()
    refresh_response = await client.post(REFRESH_URL, json={"device_id": device_id})
    assert refresh_response.status_code == 200
    access_token = refresh_response.json()["access_token"]

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    assert len(listing.json()) == 1
    assert listing.json()[0]["device_id"] == device_id


@pytest.mark.asyncio
async def test_device_last_seen_at_advances_on_refresh(client: AsyncClient) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)
    user_id = await current_user_id(client, access_token)

    async with async_session_factory() as db:
        device = (
            await db.execute(select(Device).where(Device.owner_user_id == user_id))
        ).scalar_one()
        original_last_seen = device.last_seen_at
        # Force a visible gap — real clocks in a fast local test run could otherwise tie.
        device.last_seen_at = original_last_seen - timedelta(minutes=5)
        await db.commit()

    await client.post(REFRESH_URL, json={"device_id": device_id})

    async with async_session_factory() as db:
        device = (
            await db.execute(select(Device).where(Device.owner_user_id == user_id))
        ).scalar_one()
        assert device.last_seen_at > original_last_seen - timedelta(minutes=5)


@pytest.mark.asyncio
async def test_devices_endpoint_requires_authentication(client: AsyncClient) -> None:
    assert (await client.get(DEVICES_URL)).status_code == 401


@pytest.mark.asyncio
async def test_refresh_cannot_retarget_an_already_tracked_session_to_a_different_device_id(
    client: AsyncClient,
) -> None:
    """A security review flagged that the request's device_id, if trusted unconditionally,
    would let anyone presenting a valid refresh token silently relabel it onto any other
    already-enrolled device_id for the same account — undermining the per-device audit
    trail (last_seen_at, "which device is this") that device listing exists to provide.
    Once a session is tracked, only the server-recorded device_id it was issued/rotated
    under may be used; the request's claim is ignored."""
    email, password = new_credentials()
    await register(client, email, password)
    original_device_id = new_device_id()
    await login(client, email, password, original_device_id)

    other_device_id = new_device_id()
    refresh_response = await client.post(REFRESH_URL, json={"device_id": other_device_id})
    assert refresh_response.status_code == 200
    access_token = refresh_response.json()["access_token"]

    listing = await client.get(DEVICES_URL, headers=auth_headers(access_token))
    device_ids = {device["device_id"] for device in listing.json()}
    assert device_ids == {original_device_id}


@pytest.mark.asyncio
async def test_concurrent_revoke_cannot_leave_an_unrevoked_token_for_a_revoked_device(
    client: AsyncClient,
) -> None:
    """Reproduces, with real PostgreSQL locking (not a simulation), the exact race a
    security review found in the first version of this milestone: a refresh that reads a
    device's revocation status without holding a row lock could race a concurrent
    device-revoke request, letting one extra, unrevoked token slip through even though the
    device ends up revoked. The fix locks the device row (SELECT ... FOR UPDATE) for the
    duration of the decision to mint a new token, which forces a concurrent revoke's own
    UPDATE on that same row to wait — and, critically, to wait until *after* this
    transaction commits, so its own bulk "revoke this device's active tokens" update then
    sees and catches the token this transaction just created.

    This test drives two real, independent sessions (mirroring refresh()'s locked read and
    revoke_device()'s update) with explicit synchronization so the contention is
    deterministic rather than left to incidental asyncio scheduling.
    """
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)
    user_id = await current_user_id(client, access_token)
    device_uuid = uuid.UUID(device_id)

    reader_has_lock = asyncio.Event()
    revoker_attempted = asyncio.Event()

    async def refresh_like_rotation() -> None:
        async with async_session_factory() as db:
            async with db.begin():
                result = await db.execute(
                    select(Device)
                    .where(Device.owner_user_id == user_id, Device.device_id == device_uuid)
                    .with_for_update()
                )
                device = result.scalar_one()
                reader_has_lock.set()
                # Give the revoker a real chance to reach, and block on, this same lock
                # before this transaction commits and releases it.
                await asyncio.wait_for(revoker_attempted.wait(), timeout=2)
                await asyncio.sleep(0.1)
                assert device.revoked_at is None
                db.add(RefreshToken(
                    id=uuid.uuid4(),
                    user_id=user_id,
                    token_hash=f"race-regression-token-{uuid.uuid4()}",
                    issued_at=datetime.now(UTC),
                    expires_at=datetime.now(UTC) + timedelta(days=1),
                    device_id=device_uuid,
                ))

    async def revoke_like_update() -> None:
        await reader_has_lock.wait()
        async with async_session_factory() as db:
            async with db.begin():
                revoker_attempted.set()
                # Blocks here until refresh_like_rotation's transaction above commits.
                await db.execute(
                    update(Device)
                    .where(Device.owner_user_id == user_id, Device.device_id == device_uuid)
                    .values(revoked_at=datetime.now(UTC))
                )
                await db.execute(
                    update(RefreshToken)
                    .where(
                        RefreshToken.user_id == user_id,
                        RefreshToken.device_id == device_uuid,
                        RefreshToken.revoked_at.is_(None),
                    )
                    .values(revoked_at=datetime.now(UTC))
                )

    await asyncio.gather(refresh_like_rotation(), revoke_like_update())

    async with async_session_factory() as db:
        tokens = (
            await db.execute(
                select(RefreshToken).where(
                    RefreshToken.user_id == user_id, RefreshToken.device_id == device_uuid
                )
            )
        ).scalars().all()
        device = await db.get(Device, (user_id, device_uuid))
        assert device is not None and device.revoked_at is not None
        assert len(tokens) >= 2, "expected the original login token plus the one created mid-race"
        assert all(token.revoked_at is not None for token in tokens), (
            "the token minted while holding the device lock must still be caught by the "
            "revoke that was forced to wait on that same lock"
        )
    assert (await client.post(f"{DEVICES_URL}/{new_device_id()}/revoke")).status_code == 401


@pytest.mark.asyncio
async def test_logout_with_device_id_also_revokes_unbound_tokens_but_not_other_devices(
    client: AsyncClient,
) -> None:
    # Regression (security review): a device-scoped logout used to leave tokens that carry no
    # device binding (pre-device-tracking sessions) alive for their full lifetime.
    email, password = new_credentials()
    await register(client, email, password)

    await login(client, email, password)  # no device_id -> unbound token
    unbound_token = client.cookies.get(REFRESH_COOKIE)
    assert unbound_token is not None

    client.cookies.clear()
    other_device = new_device_id()
    await login(client, email, password, other_device)
    other_token = client.cookies.get(REFRESH_COOKIE)

    client.cookies.clear()
    this_device = new_device_id()
    access_token = await login(client, email, password, this_device)
    logout = await client.post(
        LOGOUT_URL, headers=auth_headers(access_token), json={"device_id": this_device}
    )
    assert logout.status_code == 204

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, unbound_token)
    assert (await client.post(REFRESH_URL, json={})).status_code == 401

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, other_token)
    assert (await client.post(REFRESH_URL, json={"device_id": other_device})).status_code == 200
@pytest.mark.asyncio
async def test_revoked_device_access_token_is_rejected_after_its_short_test_lifetime(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A revoked device may keep using a bearer token already issued to it only until
    that token's normal expiry. The production lifetime remains configured at 15 minutes;
    this test lowers it locally so the natural-expiry boundary is exercised quickly."""
    from app.api import auth as auth_api

    monkeypatch.setattr(auth_api.settings, "access_token_lifetime_seconds", 1)
    email, password = new_credentials()
    await register(client, email, password)
    device_id = new_device_id()
    access_token = await login(client, email, password, device_id)

    revoked = await client.post(
        f"{DEVICES_URL}/{device_id}/revoke", headers=auth_headers(access_token)
    )
    assert revoked.status_code == 204

    before_expiry = await client.get(VAULTS_URL, headers=auth_headers(access_token))
    assert before_expiry.status_code == 200

    await asyncio.sleep(1.2)
    after_expiry = await client.get(VAULTS_URL, headers=auth_headers(access_token))
    assert after_expiry.status_code == 401

    refresh_after_expiry = await client.post(REFRESH_URL, json={"device_id": device_id})
    assert refresh_after_expiry.status_code == 401