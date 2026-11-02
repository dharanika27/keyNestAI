"""Legacy record write hardening regression tests against PostgreSQL.

Requires the dedicated development database (docker compose up -d).
"""

import base64
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select

from app.api import vaults as vaults_module
from app.api.vaults import LEGACY_RECORD_MAX_BODY_BYTES
from app.db import async_session_factory
from app.models import VaultRecord, VaultSyncChange

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"


def credential() -> tuple[str, str]:
    return f"{uuid.uuid4()}@example.com", "synthetic-record-password-123"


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


async def create_record(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, marker: int = 1):
    return await client.post(
        f"/api/v1/vaults/{vault_id}/records",
        headers=auth(token),
        json={
            "id": str(record_id), "format_version": 1,
            "created_at_ms": 1700000000100, "updated_at_ms": 1700000000100,
            "ciphertext_b64": b64(bytes([marker]) * 41),
        },
    )


async def update_record(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, base_version: int, marker: int = 2):
    return await client.put(
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers=auth(token),
        json={
            "base_version": base_version, "format_version": 1,
            "updated_at_ms": 1700000000200 + base_version,
            "ciphertext_b64": b64(bytes([marker]) * 41),
        },
    )


async def delete_record(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, base_version: int):
    return await client.request(
        "DELETE",
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers=auth(token),
        json={"base_version": base_version, "idempotency_key": str(uuid.uuid4()), "deleted_at_ms": 1700000000300},
    )


async def stored_record_count(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(
            select(func.count()).select_from(VaultRecord).where(VaultRecord.vault_id == vault_id)
        )
        return int(result.scalar_one())


async def change_count(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(
            select(func.count()).select_from(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id)
        )
        return int(result.scalar_one())


async def stored_record(vault_id: uuid.UUID, record_id: uuid.UUID) -> VaultRecord | None:
    async with async_session_factory() as session:
        result = await session.execute(
            select(VaultRecord).where(VaultRecord.vault_id == vault_id, VaultRecord.record_id == record_id)
        )
        row = result.scalar_one_or_none()
        if row is not None:
            session.expunge(row)
        return row


def oversized_json_body() -> bytes:
    return b" " * (LEGACY_RECORD_MAX_BODY_BYTES + 1)


@pytest.mark.asyncio
async def test_oversized_create_body_is_rejected_and_persists_nothing(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await client.post(
        f"/api/v1/vaults/{vault_id}/records",
        headers={**auth(token), "content-type": "application/json"},
        content=oversized_json_body(),
    )

    assert response.status_code == 413
    assert response.json() == {"detail": "Request body too large"}
    assert await stored_record_count(vault_id) == 0
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_oversized_update_body_leaves_version_and_change_log_unchanged(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await create_record(client, token, vault_id, record_id, marker=1)).status_code == 201
    before = await stored_record(vault_id, record_id)
    changes_before = await change_count(vault_id)

    response = await client.put(
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers={**auth(token), "content-type": "application/json"},
        content=oversized_json_body(),
    )

    assert response.status_code == 413
    after = await stored_record(vault_id, record_id)
    assert after is not None and before is not None
    assert after.version == before.version == 1
    assert after.ciphertext == before.ciphertext
    assert await change_count(vault_id) == changes_before


@pytest.mark.asyncio
async def test_oversized_delete_body_leaves_record_active(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await create_record(client, token, vault_id, record_id)).status_code == 201
    changes_before = await change_count(vault_id)

    response = await client.request(
        "DELETE",
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers={**auth(token), "content-type": "application/json"},
        content=oversized_json_body(),
    )

    assert response.status_code == 413
    record = await stored_record(vault_id, record_id)
    assert record is not None and record.tombstone is False and record.version == 1
    assert await change_count(vault_id) == changes_before


@pytest.mark.asyncio
async def test_streamed_oversized_create_body_is_rejected_without_persisting(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    async def chunks():
        chunk = b" " * (LEGACY_RECORD_MAX_BODY_BYTES // 2 + 1)
        yield chunk
        yield chunk

    response = await client.post(
        f"/api/v1/vaults/{vault_id}/records",
        headers={**auth(token), "content-type": "application/json"},
        content=chunks(),
    )

    assert response.status_code == 413
    assert await stored_record_count(vault_id) == 0
    assert await change_count(vault_id) == 0


@pytest.mark.asyncio
async def test_create_rate_limit_is_per_user_and_rejections_persist_nothing(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(vaults_module, "LEGACY_RECORD_WRITE_RATE_LIMIT", "2/minute")
    token_a = await login(client)
    token_b = await login(client)
    vault_a, vault_b = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token_a, vault_a)
    await create_vault(client, token_b, vault_b)

    statuses = [(await create_record(client, token_a, vault_a, uuid.uuid4(), marker=i + 1)).status_code for i in range(3)]
    assert statuses == [201, 201, 429]
    assert await stored_record_count(vault_a) == 2
    assert await change_count(vault_a) == 2

    other_user = await create_record(client, token_b, vault_b, uuid.uuid4(), marker=9)
    assert other_user.status_code == 201


@pytest.mark.asyncio
async def test_update_rate_limit_rejects_without_mutation_and_budgets_are_per_route(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each legacy write route has its own per-user budget (slowapi keys
    # buckets by route), so exhausting update does not limit delete.
    monkeypatch.setattr(vaults_module, "LEGACY_RECORD_WRITE_RATE_LIMIT", "2/minute")
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await create_record(client, token, vault_id, record_id)).status_code == 201

    assert (await update_record(client, token, vault_id, record_id, base_version=1, marker=2)).status_code == 200
    assert (await update_record(client, token, vault_id, record_id, base_version=2, marker=3)).status_code == 200
    limited_update = await update_record(client, token, vault_id, record_id, base_version=3, marker=4)
    assert limited_update.status_code == 429
    record = await stored_record(vault_id, record_id)
    assert record is not None and record.version == 3
    changes_after_update = await change_count(vault_id)

    delete = await delete_record(client, token, vault_id, record_id, base_version=3)
    assert delete.status_code == 204
    record = await stored_record(vault_id, record_id)
    assert record is not None and record.tombstone is True and record.version == 4
    assert await change_count(vault_id) == changes_after_update + 1


@pytest.mark.asyncio
async def test_unauthenticated_writes_return_401_and_do_not_consume_quota(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(vaults_module, "LEGACY_RECORD_WRITE_RATE_LIMIT", "2/minute")
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    for _ in range(3):
        unauth_create = await client.post(
            f"/api/v1/vaults/{vault_id}/records",
            json={"id": str(uuid.uuid4()), "format_version": 1, "created_at_ms": 1, "updated_at_ms": 1, "ciphertext_b64": b64(bytes(41))},
        )
        assert unauth_create.status_code == 401
        unauth_delete = await client.request(
            "DELETE",
            f"/api/v1/vaults/{vault_id}/records/{record_id}",
            json={"base_version": 1, "idempotency_key": str(uuid.uuid4()), "deleted_at_ms": 1},
        )
        assert unauth_delete.status_code == 401

    assert await stored_record_count(vault_id) == 0
    assert (await create_record(client, token, vault_id, record_id, marker=1)).status_code == 201
    assert (await create_record(client, token, vault_id, uuid.uuid4(), marker=2)).status_code == 201
    assert (await create_record(client, token, vault_id, uuid.uuid4(), marker=3)).status_code == 429


@pytest.mark.asyncio
async def test_cross_user_write_is_not_found_and_does_not_mutate(client: AsyncClient) -> None:
    token_a = await login(client)
    token_b = await login(client)
    vault_a, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token_a, vault_a)
    assert (await create_record(client, token_a, vault_a, record_id)).status_code == 201
    changes_before = await change_count(vault_a)

    update = await update_record(client, token_b, vault_a, record_id, base_version=1)
    delete = await delete_record(client, token_b, vault_a, record_id, base_version=1)

    assert update.status_code == 404
    assert delete.status_code == 404
    record = await stored_record(vault_a, record_id)
    assert record is not None and record.version == 1 and record.tombstone is False
    assert await change_count(vault_a) == changes_before
