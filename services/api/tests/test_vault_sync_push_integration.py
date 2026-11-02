import asyncio
import base64
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.db import async_session_factory
from app.models import Vault, VaultRecord, VaultSyncChange, VaultSyncOperation, VaultSyncState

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


def ciphertext(marker: int = 1) -> str:
    return b64(bytes([marker]) * 41)


async def create_vault(client: AsyncClient, token: str, vault_id: uuid.UUID) -> None:
    response = await client.post(
        "/api/v1/vaults",
        headers=auth(token),
        json={
            "id": str(vault_id),
            "format_version": 1,
            "kdf_salt_b64": b64(bytes(16)),
            "kdf_tier": "desktop_moderate",
            "wrapped_vault_key_b64": b64(bytes(73)),
            "created_at_ms": 1700000000000,
        },
    )
    assert response.status_code == 201


def upsert(operation_id: str, record_id: uuid.UUID, *, base_version: int | None = None, marker: int = 1, record_version: int | None = None, created_at: int = 1700000000100) -> dict:
    return {
        "operation_id": operation_id,
        "kind": "upsert",
        "record_id": str(record_id),
        "base_version": base_version,
        "record_version": record_version if record_version is not None else (1 if base_version is None else base_version + 1),
        "format_version": 1,
        "created_at_ms": created_at,
        "updated_at_ms": created_at + 1,
        "ciphertext_b64": ciphertext(marker),
    }


@pytest.mark.asyncio
async def test_sync_push_create_duplicate_retry_and_fingerprint_mismatch(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    operation = upsert("upsert:create:" + str(record_id), record_id)
    url = f"/api/v1/vaults/{vault_id}/sync/push"

    first = await client.post(url, headers=auth(token), json={"operations": [operation]})
    assert first.status_code == 200
    assert first.json()["results"][0]["status"] == "applied"

    retry = await client.post(url, headers=auth(token), json={"operations": [operation]})
    assert retry.status_code == 200
    assert retry.json()["results"][0]["status"] == "already_applied"

    mismatch = dict(operation)
    mismatch["ciphertext_b64"] = ciphertext(2)
    conflict = await client.post(url, headers=auth(token), json={"operations": [mismatch]})
    assert conflict.status_code == 409
    assert conflict.json()["results"][0]["status"] == "conflict"

    async with async_session_factory() as db:
        record = await db.get(VaultRecord, (vault_id, record_id))
        changes = (await db.execute(select(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id))).scalars().all()
        operations = (await db.execute(select(VaultSyncOperation).where(VaultSyncOperation.vault_id == vault_id))).scalars().all()
        assert record is not None and record.version == 1 and record.ciphertext == bytes([1]) * 41
        assert len(changes) == 1
        assert len(operations) == 1


@pytest.mark.asyncio
async def test_sync_push_concurrent_updates_stale_cas_delete_retry_and_tombstone(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    url = f"/api/v1/vaults/{vault_id}/sync/push"

    created = await client.post(url, headers=auth(token), json={"operations": [upsert("create-1", record_id)]})
    assert created.status_code == 200

    operations = [
        upsert("update-1", record_id, base_version=1, marker=2, created_at=1700000000200),
        upsert("update-2", record_id, base_version=1, marker=3, created_at=1700000000300),
    ]
    responses = await asyncio.gather(*(client.post(url, headers=auth(token), json={"operations": [operation]}) for operation in operations))
    statuses = []
    for response in responses:
        statuses.append(response.json()["results"][0]["status"])
    assert statuses.count("applied") == 1
    assert statuses.count("conflict") == 1

    stale = await client.post(url, headers=auth(token), json={"operations": [upsert("update-stale", record_id, base_version=1, marker=4)]})
    assert stale.status_code == 409

    async with async_session_factory() as db:
        record = await db.get(VaultRecord, (vault_id, record_id))
        assert record is not None and record.version == 2

    delete_operation = {
        "operation_id": "delete-1",
        "kind": "delete",
        "record_id": str(record_id),
        "base_version": 2,
        "record_version": 3,
        "deleted_at_ms": 1700000000400,
    }
    deleted = await client.post(url, headers=auth(token), json={"operations": [delete_operation]})
    assert deleted.status_code == 200
    retry = await client.post(url, headers=auth(token), json={"operations": [delete_operation]})
    assert retry.status_code == 200
    assert retry.json()["results"][0]["status"] == "already_applied"

    async with async_session_factory() as db:
        record = await db.get(VaultRecord, (vault_id, record_id))
        vault = await db.get(Vault, vault_id)
        state = await db.get(VaultSyncState, (vault.owner_user_id, vault_id))
        changes = (await db.execute(select(VaultSyncChange.change_seq).where(VaultSyncChange.vault_id == vault_id).order_by(VaultSyncChange.change_seq))).scalars().all()
        assert record is not None and record.tombstone is True and record.version == 3
        assert state is not None and state.last_change_seq == len(changes)
        assert changes == [1, 2, 3]


@pytest.mark.asyncio
async def test_sync_push_cross_user_batch_limit_unknown_field_and_plain_envelope_only(client: AsyncClient) -> None:
    token_a = await login(client)
    token_b = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token_a, vault_id)

    unauthorized = await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token_b),
        json={"operations": [upsert("cross-user", record_id)]},
    )
    assert unauthorized.status_code == 404

    unknown = await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token_a),
        json={"operations": [dict(upsert("unknown-field", record_id), plaintext_password="must-not-be-accepted")]},
    )
    assert unknown.status_code == 422

    missing_ciphertext = dict(upsert("missing-envelope", record_id))
    missing_ciphertext.pop("ciphertext_b64")
    malformed = await client.post(f"/api/v1/vaults/{vault_id}/sync/push", headers=auth(token_a), json={"operations": [missing_ciphertext]})
    assert malformed.status_code == 422

    operations = [upsert(f"limit-{index}", uuid.uuid4(), created_at=1700000001000 + index) for index in range(101)]
    too_many = await client.post(f"/api/v1/vaults/{vault_id}/sync/push", headers=auth(token_a), json={"operations": operations})
    assert too_many.status_code == 422


@pytest.mark.asyncio
async def test_sync_push_stale_delete_not_found_and_transaction_state(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    url = f"/api/v1/vaults/{vault_id}/sync/push"

    missing_delete = {
        "operation_id": "delete-missing",
        "kind": "delete",
        "record_id": str(record_id),
        "base_version": 1,
        "record_version": 2,
        "deleted_at_ms": 1700000000500,
    }
    missing = await client.post(url, headers=auth(token), json={"operations": [missing_delete]})
    assert missing.status_code == 409
    assert missing.json()["results"][0]["status"] == "not_found"

    async with async_session_factory() as db:
        states = (await db.execute(select(VaultSyncState).where(VaultSyncState.vault_id == vault_id))).scalars().all()
        assert len(states) == 1
        assert (await db.execute(select(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id))).scalars().all() == []

    retry_missing = await client.post(url, headers=auth(token), json={"operations": [missing_delete]})
    assert retry_missing.status_code == 409
    assert retry_missing.json()["results"][0]["status"] == "not_found"
