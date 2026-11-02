"""Regression tests: legacy /records mutations must be recorded in the same
sync change log that /sync/pull serves.

Requires a reachable PostgreSQL at DATABASE_URL (docker compose up -d).
Intentionally not skipped or mocked when the database is unavailable.
"""

import asyncio
import base64
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import func, select

from app.api import vaults as vaults_module
from app.db import async_session_factory
from app.models import VaultRecord, VaultSyncChange, VaultSyncState

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"
CREATED_AT = 1700000000100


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


async def legacy_create(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, marker: int) -> dict:
    return await client.post(
        f"/api/v1/vaults/{vault_id}/records",
        headers=auth(token),
        json={
            "id": str(record_id), "format_version": 1,
            "created_at_ms": CREATED_AT, "updated_at_ms": CREATED_AT,
            "ciphertext_b64": b64(bytes([marker]) * 41),
        },
    )


async def legacy_update(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, base_version: int, marker: int) -> dict:
    return await client.put(
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers=auth(token),
        json={
            "base_version": base_version, "format_version": 1,
            "updated_at_ms": CREATED_AT + 10 * base_version,
            "ciphertext_b64": b64(bytes([marker]) * 41),
        },
    )


async def legacy_delete(client: AsyncClient, token: str, vault_id: uuid.UUID, record_id: uuid.UUID, base_version: int, key: uuid.UUID) -> dict:
    return await client.request(
        "DELETE",
        f"/api/v1/vaults/{vault_id}/records/{record_id}",
        headers=auth(token),
        json={
            "base_version": base_version, "idempotency_key": str(key),
            "deleted_at_ms": CREATED_AT + 100,
        },
    )


async def pull_all(client: AsyncClient, token: str, vault_id: uuid.UUID, cursor: str | None = None) -> list[dict]:
    changes: list[dict] = []
    params: dict[str, str | int] = {"limit": 100}
    if cursor is not None:
        params["cursor"] = cursor
    response = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params=params)
    assert response.status_code == 200
    changes.extend(response.json()["changes"])
    return changes


async def change_count(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(
            select(func.count()).select_from(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id)
        )
        return int(result.scalar_one())


async def last_change_seq(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(
            select(VaultSyncState.last_change_seq).where(VaultSyncState.vault_id == vault_id)
        )
        return int(result.scalar_one_or_none() or 0)


@pytest.mark.asyncio
async def test_legacy_create_update_delete_all_appear_in_sync_pull(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    assert (await legacy_create(client, token, vault_id, record_id, 1)).status_code == 201
    assert (await legacy_update(client, token, vault_id, record_id, 1, 2)).status_code == 200
    assert (await legacy_delete(client, token, vault_id, record_id, 2, uuid.uuid4())).status_code == 204

    changes = await pull_all(client, token, vault_id)
    assert [c["change_seq"] for c in changes] == [1, 2, 3]
    assert [(c["kind"], c["version"], c["base_version"]) for c in changes] == [
        ("upsert", 1, None),
        ("upsert", 2, 1),
        ("delete", 3, 2),
    ]
    assert changes[0]["ciphertext_b64"] == b64(bytes([1]) * 41)
    assert changes[1]["ciphertext_b64"] == b64(bytes([2]) * 41)
    assert changes[2]["ciphertext_b64"] is None
    assert changes[2]["deleted_at_ms"] == CREATED_AT + 100
    assert all(c["record_id"] == str(record_id) for c in changes)


@pytest.mark.asyncio
async def test_legacy_update_after_a_pull_cursor_is_delivered_to_the_next_pull(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await legacy_create(client, token, vault_id, record_id, 1)).status_code == 201

    first = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params={"limit": 100})
    cursor = first.json()["cursor"]
    assert [c["change_seq"] for c in first.json()["changes"]] == [1]

    assert (await legacy_update(client, token, vault_id, record_id, 1, 9)).status_code == 200

    resumed = await pull_all(client, token, vault_id, cursor=cursor)
    assert [(c["change_seq"], c["kind"], c["version"]) for c in resumed] == [(2, "upsert", 2)]
    assert resumed[0]["ciphertext_b64"] == b64(bytes([9]) * 41)


@pytest.mark.asyncio
async def test_stale_legacy_update_and_missing_record_append_no_change(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await legacy_create(client, token, vault_id, record_id, 1)).status_code == 201

    seq_before = await last_change_seq(vault_id)
    count_before = await change_count(vault_id)

    stale = await legacy_update(client, token, vault_id, record_id, 5, 7)
    assert stale.status_code == 409

    missing = await legacy_update(client, token, vault_id, uuid.uuid4(), 1, 7)
    assert missing.status_code == 404

    assert await last_change_seq(vault_id) == seq_before
    assert await change_count(vault_id) == count_before


@pytest.mark.asyncio
async def test_legacy_delete_exact_replay_appends_no_second_change(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    key = uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await legacy_create(client, token, vault_id, record_id, 1)).status_code == 201
    assert (await legacy_delete(client, token, vault_id, record_id, 1, key)).status_code == 204

    seq_after_first_delete = await last_change_seq(vault_id)
    replay = await legacy_delete(client, token, vault_id, record_id, 1, key)
    assert replay.status_code == 204

    assert await last_change_seq(vault_id) == seq_after_first_delete
    changes = await pull_all(client, token, vault_id)
    assert [c["kind"] for c in changes] == ["upsert", "delete"]


@pytest.mark.asyncio
async def test_duplicate_legacy_create_rolls_back_without_change(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await legacy_create(client, token, vault_id, record_id, 1)).status_code == 201

    seq_before = await last_change_seq(vault_id)
    count_before = await change_count(vault_id)

    duplicate = await legacy_create(client, token, vault_id, record_id, 2)
    assert duplicate.status_code == 409

    assert await last_change_seq(vault_id) == seq_before
    assert await change_count(vault_id) == count_before


@pytest.mark.asyncio
async def test_failed_change_append_rolls_back_canonical_legacy_write(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    def failing_append(*args: object, **kwargs: object) -> int:
        raise RuntimeError("synthetic change-log failure")

    async def failing_append_async(*args: object, **kwargs: object) -> int:
        failing_append()
        return 0

    monkeypatch.setattr(vaults_module, "append_sync_change", failing_append_async)
    with pytest.raises(RuntimeError, match="synthetic change-log failure"):
        await legacy_create(client, token, vault_id, record_id, 1)
    monkeypatch.undo()

    async with async_session_factory() as session:
        canonical = await session.execute(
            select(VaultRecord.record_id).where(VaultRecord.vault_id == vault_id, VaultRecord.record_id == record_id)
        )
        assert canonical.scalar_one_or_none() is None
    assert await change_count(vault_id) == 0
    assert await last_change_seq(vault_id) == 0


@pytest.mark.asyncio
async def test_concurrent_legacy_and_push_writes_allocate_unique_contiguous_sequences(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    legacy_ids = [uuid.uuid4() for _ in range(6)]
    push_ids = [uuid.uuid4() for _ in range(6)]

    def push_operation(record_id: uuid.UUID, index: int) -> dict:
        return {
            "operation_id": f"push-{index}-{record_id}", "kind": "upsert", "record_id": str(record_id),
            "base_version": None, "record_version": 1, "format_version": 1,
            "created_at_ms": CREATED_AT, "updated_at_ms": CREATED_AT + 1,
            "ciphertext_b64": b64(bytes([index + 20]) * 41),
        }

    legacy_tasks = [legacy_create(client, token, vault_id, record_id, index + 1) for index, record_id in enumerate(legacy_ids)]
    push_tasks = [
        client.post(
            f"/api/v1/vaults/{vault_id}/sync/push",
            headers=auth(token),
            json={"operations": [push_operation(record_id, index)]},
        )
        for index, record_id in enumerate(push_ids)
    ]
    results = await asyncio.gather(*legacy_tasks, *push_tasks)

    assert all(r.status_code in (200, 201) for r in results), [r.status_code for r in results]

    changes = await pull_all(client, token, vault_id)
    seqs = [c["change_seq"] for c in changes]
    assert seqs == list(range(1, 13))
    assert len(set(seqs)) == len(seqs)
    assert {c["record_id"] for c in changes} == {str(r) for r in legacy_ids + push_ids}
    assert await last_change_seq(vault_id) == 12
