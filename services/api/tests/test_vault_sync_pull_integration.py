import base64
import uuid

import pytest
from httpx import AsyncClient

from app.db import async_session_factory
from app.api.vaults import encode_sync_cursor
from app.models import Vault, VaultSyncChange, VaultSyncState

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


def upsert(operation_id: str, record_id: uuid.UUID, marker: int, created_at: int = 1700000000100) -> dict:
    return {
        "operation_id": operation_id, "kind": "upsert", "record_id": str(record_id),
        "base_version": None, "record_version": 1, "format_version": 1,
        "created_at_ms": created_at, "updated_at_ms": created_at + 1,
        "ciphertext_b64": b64(bytes([marker]) * 41),
    }


async def push(client: AsyncClient, token: str, vault_id: uuid.UUID, operation: dict) -> dict:
    response = await client.post(f"/api/v1/vaults/{vault_id}/sync/push", headers=auth(token), json={"operations": [operation]})
    assert response.status_code == 200
    return response.json()


@pytest.mark.asyncio
async def test_sync_pull_multiple_pages_duplicate_reads_and_empty_stream(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    empty = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params={"limit": 2})
    assert empty.status_code == 200
    assert empty.json()["changes"] == []
    assert empty.json()["has_more"] is False
    assert empty.json()["end_of_stream"] is True

    for index in range(1, 6):
        await push(client, token, vault_id, upsert(f"create-{index}", uuid.uuid4(), index, 1700000000100 + index))

    first_url = f"/api/v1/vaults/{vault_id}/sync/pull"
    first = await client.get(first_url, headers=auth(token), params={"limit": 2})
    assert first.status_code == 200
    first_body = first.json()
    assert [change["change_seq"] for change in first_body["changes"]] == [1, 2]
    assert first_body["has_more"] is True

    second = await client.get(first_url, headers=auth(token), params={"cursor": first_body["cursor"], "limit": 2})
    assert second.status_code == 200
    second_body = second.json()
    assert [change["change_seq"] for change in second_body["changes"]] == [3, 4]

    replay = await client.get(first_url, headers=auth(token), params={"cursor": first_body["cursor"], "limit": 2})
    assert replay.status_code == 200
    assert replay.json()["changes"] == second_body["changes"]

    third = await client.get(first_url, headers=auth(token), params={"cursor": second_body["cursor"], "limit": 2})
    assert third.status_code == 200
    assert [change["change_seq"] for change in third.json()["changes"]] == [5]
    assert third.json()["has_more"] is False
    assert third.json()["end_of_stream"] is True


@pytest.mark.asyncio
async def test_sync_pull_concurrent_write_after_first_page(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)
    await push(client, token, vault_id, upsert("concurrent-1", uuid.uuid4(), 1))

    first = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params={"limit": 1})
    assert first.status_code == 200
    cursor = first.json()["cursor"]

    await push(client, token, vault_id, upsert("concurrent-2", uuid.uuid4(), 2))

    second = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params={"cursor": cursor, "limit": 10})
    assert second.status_code == 200
    assert [change["change_seq"] for change in second.json()["changes"]] == [2]


@pytest.mark.asyncio
async def test_sync_pull_tombstone_and_plaintext_field_exclusion(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    await push(client, token, vault_id, upsert("tombstone-create", record_id, 1))

    delete_operation = {
        "operation_id": "tombstone-delete", "kind": "delete", "record_id": str(record_id),
        "base_version": 1, "record_version": 2, "deleted_at_ms": 1700000000200,
    }
    await push(client, token, vault_id, delete_operation)

    response = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token), params={"limit": 100})
    assert response.status_code == 200
    changes = response.json()["changes"]
    assert len(changes) == 2
    assert changes[1]["kind"] == "delete"
    assert changes[1]["version"] == 2
    assert changes[1]["deleted_at_ms"] == 1700000000200
    assert changes[1]["ciphertext_b64"] is None
    serialized = response.text.lower()
    for forbidden in ("plaintext_password", "master_password", "wrapped_vault_key", "derived_key", "kdf_salt"):
        assert forbidden not in serialized


@pytest.mark.asyncio
async def test_sync_pull_invalid_cursor_cross_user_and_future_cursor(client: AsyncClient) -> None:
    token_a = await login(client)
    token_b = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token_a, vault_id)

    invalid = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token_a), params={"cursor": "not-a-cursor"})
    assert invalid.status_code == 400

    bounded = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token_a), params={"limit": 1001})
    assert bounded.status_code == 422

    unauthorized = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token_b))
    assert unauthorized.status_code == 404

    await push(client, token_a, vault_id, upsert("future-source", uuid.uuid4(), 1))
    normal = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token_a))
    cursor = normal.json()["cursor"]

    async with async_session_factory() as db:
        vault = await db.get(Vault, vault_id)
        assert vault is not None
        owner_id = vault.owner_user_id
    future_cursor = encode_sync_cursor(owner_id, vault_id, 999999999)
    future = await client.get(f"/api/v1/vaults/{vault_id}/sync/pull", headers=auth(token_a), params={"cursor": future_cursor})
    assert future.status_code == 409

    cross_vault = uuid.uuid4()
    await create_vault(client, token_a, cross_vault)
    wrong_vault = await client.get(f"/api/v1/vaults/{cross_vault}/sync/pull", headers=auth(token_a), params={"cursor": cursor})
    assert wrong_vault.status_code == 400


@pytest.mark.asyncio
async def test_sync_pull_retention_gap_cursor_without_deleting_history(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    async with async_session_factory() as db:
        vault = await db.get(Vault, vault_id)
        assert vault is not None
        owner_id = vault.owner_user_id
        db.add(VaultSyncState(owner_user_id=owner_id, vault_id=vault_id, last_change_seq=10, updated_at_ms=1700000000200))
        db.add(VaultSyncChange(
            owner_user_id=owner_id,
            vault_id=vault_id,
            change_seq=10,
            operation_id="retained-after-gap",
            record_id=uuid.uuid4(),
            kind="upsert",
            base_version=None,
            record_version=1,
            format_version=1,
            created_at_ms=1700000000100,
            updated_at_ms=1700000000101,
            ciphertext=bytes([7]) * 41,
        ))
        await db.commit()

    gap_cursor = encode_sync_cursor(owner_id, vault_id, 2)
    response = await client.get(
        f"/api/v1/vaults/{vault_id}/sync/pull",
        headers=auth(token),
        params={"cursor": gap_cursor, "limit": 100},
    )
    assert response.status_code == 410
    assert "retained history" in response.json()["detail"]

    async with async_session_factory() as db:
        retained = await db.execute(VaultSyncChange.__table__.select().where(VaultSyncChange.vault_id == vault_id))
        assert retained.first() is not None
