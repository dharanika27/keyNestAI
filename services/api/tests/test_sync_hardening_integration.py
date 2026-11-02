"""Sync request-size and rate-limit regression tests against PostgreSQL.

Requires the dedicated development database (docker compose up -d).
"""

import base64
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select

from app.api import vaults as vaults_module
from app.api.vaults import ENCODED_CIPHERTEXT_MAX_LENGTH, MAX_CIPHERTEXT_BYTES, SYNC_PUSH_MAX_BODY_BYTES
from app.db import async_session_factory
from app.models import VaultSyncChange

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"


def credential() -> tuple[str, str]:
    return f"{uuid.uuid4()}@example.com", "synthetic-sync-password-123"


async def login(client: AsyncClient) -> str:
    email, password = credential()
    await client.post(REGISTER_URL, json={"email": email, "password": password})
    response = await client.post(LOGIN_URL, json={"email": email, "password": password})
    assert response.status_code == 200
    return response.json()["access_token"]


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


async def create_vault(client: AsyncClient, token: str, vault_id: uuid.UUID) -> None:
    response = await client.post(
        "/api/v1/vaults",
        headers=auth(token),
        json={
            "id": str(vault_id), "format_version": 1,
            "kdf_salt_b64": b64(bytes(16)), "kdf_tier": "desktop_moderate",
            "wrapped_vault_key_b64": b64(bytes(73)), "created_at_ms": 1700000000000,
        },
    )
    assert response.status_code == 201


def upsert(operation_id: str, ciphertext_b64: str) -> dict:
    return {
        "operation_id": operation_id, "kind": "upsert", "record_id": str(uuid.uuid4()),
        "base_version": None, "record_version": 1, "format_version": 1,
        "created_at_ms": 1700000000100, "updated_at_ms": 1700000000101,
        "ciphertext_b64": ciphertext_b64,
    }


async def change_count(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(
            select(func.count()).select_from(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id)
        )
        return int(result.scalar_one())


async def push_raw(client: AsyncClient, token: str, vault_id: uuid.UUID, body: bytes):
    return await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers={**auth(token), "content-type": "application/json"},
        content=body,
    )


@pytest.mark.asyncio
async def test_push_body_over_the_byte_limit_is_rejected_before_parsing(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    oversized_body = b" " * (SYNC_PUSH_MAX_BODY_BYTES + 1)
    response = await push_raw(client, token, vault_id, oversized_body)

    assert response.status_code == 413
    assert response.json() == {"detail": "Request body too large"}
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_push_rejects_oversized_encoded_ciphertext_without_echoing_it(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    oversized_encoded = "A" * (ENCODED_CIPHERTEXT_MAX_LENGTH + 4)
    response = await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token),
        json={"operations": [upsert("oversized-encoded", oversized_encoded)]},
    )

    assert response.status_code == 422
    assert oversized_encoded[:64] not in response.text
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_push_rejects_decoded_ciphertext_one_byte_over_the_limit(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    over = b64(bytes(MAX_CIPHERTEXT_BYTES + 1))
    response = await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token),
        json={"operations": [upsert("decoded-over-limit", over)]},
    )

    assert response.status_code == 422
    assert over[:64] not in response.text
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_push_rejects_batches_over_one_hundred_operations(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    small = b64(bytes([1]) * 41)
    response = await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token),
        json={"operations": [upsert(f"op-{index}", small) for index in range(101)]},
    )

    assert response.status_code == 422
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_push_rate_limit_is_per_user_and_unauthenticated_calls_do_not_consume_it(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(vaults_module, "SYNC_PUSH_RATE_LIMIT", "2/minute")
    token_a = await login(client)
    token_b = await login(client)
    vault_a, vault_b = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token_a, vault_a)
    await create_vault(client, token_b, vault_b)

    small = b64(bytes([1]) * 41)
    for _ in range(3):
        unauthenticated = await client.post(
            f"/api/v1/vaults/{vault_a}/sync/push", json={"operations": [upsert("u", small)]}
        )
        assert unauthenticated.status_code == 401

    statuses = []
    for index in range(3):
        response = await client.post(
            f"/api/v1/vaults/{vault_a}/sync/push",
            headers=auth(token_a),
            json={"operations": [upsert(f"a-{index}", small)]},
        )
        statuses.append(response.status_code)
    assert statuses == [200, 200, 429]
    assert (await client.post(
        f"/api/v1/vaults/{vault_a}/sync/push",
        headers=auth(token_a),
        json={"operations": [upsert("a-after", small)]},
    )).status_code == 429

    other_user = await client.post(
        f"/api/v1/vaults/{vault_b}/sync/push",
        headers=auth(token_b),
        json={"operations": [upsert("b-0", small)]},
    )
    assert other_user.status_code == 200


@pytest.mark.asyncio
async def test_pull_rate_limit_is_enforced_per_user(client: AsyncClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vaults_module, "SYNC_PULL_RATE_LIMIT", "2/minute")
    token_a = await login(client)
    token_b = await login(client)
    vault_a, vault_b = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token_a, vault_a)
    await create_vault(client, token_b, vault_b)

    statuses = []
    for _ in range(3):
        response = await client.get(f"/api/v1/vaults/{vault_a}/sync/pull", headers=auth(token_a))
        statuses.append(response.status_code)
    assert statuses == [200, 200, 429]
    limited = await client.get(f"/api/v1/vaults/{vault_a}/sync/pull", headers=auth(token_a))
    assert limited.json()["error"].startswith("Rate limit exceeded")

    other_user = await client.get(f"/api/v1/vaults/{vault_b}/sync/pull", headers=auth(token_b))
    assert other_user.status_code == 200
