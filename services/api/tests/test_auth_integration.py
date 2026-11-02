import hashlib
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from argon2 import PasswordHasher
from httpx import AsyncClient
from sqlalchemy import select, update

from app.auth import password_helper
from app.db import async_session_factory
from app.models import RefreshToken, User

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"
REFRESH_URL = "/api/v1/auth/refresh"
LOGOUT_URL = "/api/v1/auth/logout"
ME_URL = "/api/v1/auth/me"
REFRESH_COOKIE = "keynest_refresh"


def new_credentials() -> tuple[str, str]:
    return f"{uuid.uuid4()}@example.com", "synthetic-account-password-123"


async def register(client: AsyncClient, email: str, password: str) -> None:
    response = await client.post(
        REGISTER_URL,
        json={"email": email, "password": password},
    )
    assert response.status_code == 201


async def login(client: AsyncClient, email: str, password: str) -> str:
    response = await client.post(
        LOGIN_URL,
        json={"email": email, "password": password},
    )
    assert response.status_code == 200
    return response.json()["access_token"]


def test_password_helper_rehashes_only_after_successful_verification() -> None:
    password = "synthetic-password"
    weak_helper = PasswordHasher(
        time_cost=1,
        memory_cost=19_456,
        parallelism=1,
        hash_len=32,
        salt_len=16,
    )
    weak_hash = weak_helper.hash(password)

    verified, updated_hash = password_helper.verify_and_update(password, weak_hash)
    assert verified is True
    assert updated_hash is not None
    assert password_helper._hasher.check_needs_rehash(updated_hash) is False

    verified, updated_hash = password_helper.verify_and_update(
        "incorrect-password", weak_hash
    )
    assert verified is False
    assert updated_hash is None


@pytest.mark.asyncio
async def test_successful_login_persists_rehashed_password(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    weak_helper = PasswordHasher(
        time_cost=1,
        memory_cost=19_456,
        parallelism=1,
        hash_len=32,
        salt_len=16,
    )
    weak_hash = weak_helper.hash(password)

    async with async_session_factory() as db:
        user = (
            await db.execute(select(User).where(User.email == email))
        ).scalar_one()
        user.hashed_password = weak_hash
        await db.commit()
        user_id = user.id

    login_response = await client.post(
        LOGIN_URL,
        json={"email": email, "password": password},
    )
    assert login_response.status_code == 200

    async with async_session_factory() as db:
        user = await db.get(User, user_id)
        assert user is not None
        assert user.hashed_password != weak_hash
        assert password_helper._hasher.check_needs_rehash(user.hashed_password) is False
        verified, updated_hash = password_helper.verify_and_update(
            password, user.hashed_password
        )
        assert verified is True
        assert updated_hash is None


@pytest.mark.asyncio
async def test_registration_login_protected_access_and_refresh_reuse(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    async with async_session_factory() as db:
        user = (
            await db.execute(select(User).where(User.email == email))
        ).scalar_one()
        assert user.hashed_password.startswith("$argon2id$")
        assert password_helper.verify_and_update(password, user.hashed_password) == (
            True,
            None,
        )
        user_id = user.id

    login_response = await client.post(
        LOGIN_URL,
        json={"email": email, "password": password},
    )
    assert login_response.status_code == 200
    access_token = login_response.json()["access_token"]
    cookie_header = login_response.headers["set-cookie"].lower()
    assert f"path={REFRESH_URL}" in cookie_header
    assert "secure" in cookie_header
    assert "httponly" in cookie_header
    assert "samesite=strict" in cookie_header
    assert "refresh_token" not in login_response.json()
    old_refresh_token = client.cookies.get(REFRESH_COOKIE)
    assert old_refresh_token is not None

    protected = await client.get(
        ME_URL,
        headers={"Authorization": f"Bearer {access_token}"},
    )
    assert protected.status_code == 200
    assert protected.json() == {"id": str(user_id), "email": email}
    unauthenticated = await client.get(ME_URL)
    assert unauthenticated.status_code == 401

    refresh_response = await client.post(REFRESH_URL)
    assert refresh_response.status_code == 200
    new_refresh_token = client.cookies.get(REFRESH_COOKIE)
    assert new_refresh_token is not None
    assert new_refresh_token != old_refresh_token
    assert refresh_response.json()["access_token"]

    async with async_session_factory() as db:
        tokens = (
            await db.execute(
                select(RefreshToken).where(RefreshToken.user_id == user_id)
            )
        ).scalars().all()
        assert len(tokens) == 2
        stored_hashes = {token.token_hash for token in tokens}
        assert hashlib.sha256(old_refresh_token.encode()).hexdigest() in stored_hashes
        assert old_refresh_token not in stored_hashes
        old_row = next(token for token in tokens if token.replaced_by_token_id is not None)
        assert old_row.revoked_at is not None

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, old_refresh_token)
    replay = await client.post(REFRESH_URL)
    assert replay.status_code == 401

    async with async_session_factory() as db:
        tokens = (
            await db.execute(
                select(RefreshToken).where(RefreshToken.user_id == user_id)
            )
        ).scalars().all()
        assert all(token.revoked_at is not None for token in tokens)


@pytest.mark.asyncio
async def test_logout_revokes_refresh_tokens_and_auth_schemas_reject_extras(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    invalid_registration = await client.post(
        REGISTER_URL,
        json={
            "email": email,
            "password": password,
            "vault_master_password": "synthetic-vault-master-password",
        },
    )
    assert invalid_registration.status_code == 422
    assert "synthetic-vault-master-password" not in invalid_registration.text

    await register(client, email, password)
    duplicate_registration = await client.post(
        REGISTER_URL,
        json={"email": email, "password": password},
    )
    assert duplicate_registration.status_code == 400
    assert duplicate_registration.json() == {
        "detail": "Unable to register account"
    }
    assert email not in duplicate_registration.text
    assert password not in duplicate_registration.text

    access_token = await login(client, email, password)
    refresh_token = client.cookies.get(REFRESH_COOKIE)
    assert refresh_token is not None
    user_id = uuid.UUID(
        (
            await client.get(
                ME_URL,
                headers={"Authorization": f"Bearer {access_token}"},
            )
        ).json()["id"]
    )

    logout_response = await client.post(
        LOGOUT_URL,
        headers={"Authorization": f"Bearer {access_token}"},
        json={"vault_key": "synthetic-vault-key"},
    )
    assert logout_response.status_code == 422
    assert "synthetic-vault-key" not in logout_response.text

    logout_response = await client.post(
        LOGOUT_URL,
        headers={"Authorization": f"Bearer {access_token}"},
    )
    assert logout_response.status_code == 204
    assert f"path={REFRESH_URL}" in logout_response.headers["set-cookie"].lower()
    assert "max-age=0" in logout_response.headers["set-cookie"].lower()

    client.cookies.clear()
    client.cookies.set(REFRESH_COOKIE, refresh_token)
    after_logout = await client.post(REFRESH_URL)
    assert after_logout.status_code == 401

    async with async_session_factory() as db:
        tokens = (
            await db.execute(
                select(RefreshToken).where(RefreshToken.user_id == user_id)
            )
        ).scalars().all()
        assert tokens
        assert all(token.revoked_at is not None for token in tokens)


@pytest.mark.asyncio
async def test_expired_refresh_token_is_rejected_without_rotation(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)
    await login(client, email, password)
    refresh_token = client.cookies.get(REFRESH_COOKIE)
    assert refresh_token is not None
    token_hash = hashlib.sha256(refresh_token.encode()).hexdigest()

    async with async_session_factory() as db:
        token = (
            await db.execute(
                select(RefreshToken).where(RefreshToken.token_hash == token_hash)
            )
        ).scalar_one()
        user_id = token.user_id
        await db.execute(
            update(RefreshToken)
            .where(RefreshToken.token_hash == token_hash)
            .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await db.commit()

    response = await client.post(REFRESH_URL)
    assert response.status_code == 401

    async with async_session_factory() as db:
        tokens = (
            await db.execute(
                select(RefreshToken).where(RefreshToken.user_id == user_id)
            )
        ).scalars().all()
        assert len(tokens) == 1
        assert tokens[0].token_hash == token_hash
        assert tokens[0].replaced_by_token_id is None


@pytest.mark.asyncio
async def test_repeated_invalid_login_attempts_are_rate_limited(
    client: AsyncClient,
) -> None:
    email, password = new_credentials()
    await register(client, email, password)

    for _ in range(10):
        response = await client.post(
            LOGIN_URL,
            json={"email": email, "password": "incorrect-password"},
            headers={"X-Forwarded-For": f"192.0.2.{_ + 1}"},
        )
        assert response.status_code == 401

    limited = await client.post(
        LOGIN_URL,
        json={"email": email, "password": "incorrect-password"},
    )
    assert limited.status_code == 429
