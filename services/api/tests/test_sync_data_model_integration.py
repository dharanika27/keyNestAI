import uuid
from datetime import datetime, timezone

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError

from app.db import async_session_factory
from app.models import (
    User,
    Vault,
    VaultSyncChange,
    VaultSyncOperation,
    VaultSyncState,
)


def synthetic_ciphertext() -> bytes:
    return b"\x01" * 41


async def create_user_and_vault(vault_id: uuid.UUID) -> tuple[User, Vault]:
    async with async_session_factory() as db:
        user = User(
            id=uuid.uuid4(),
            email=f"sync-{uuid.uuid4()}@example.test",
            hashed_password="synthetic",
            is_active=True,
            is_superuser=False,
            is_verified=True,
        )
        db.add(user)
        await db.flush()
        vault = Vault(
            vault_id=vault_id,
            owner_user_id=user.id,
            format_version=1,
            kdf_salt=b"\x02" * 16,
            kdf_tier="desktop_moderate",
            wrapped_vault_key=b"\x03" * 73,
            created_at_ms=1700000000000,
        )
        db.add(vault)
        await db.commit()
        return user, vault


@pytest.mark.asyncio
async def test_sync_operation_replay_is_unique_and_fingerprint_scoped() -> None:
    vault_id = uuid.uuid4()
    user, vault = await create_user_and_vault(vault_id)
    operation_id = "upsert:" + str(vault_id) + ":" + str(uuid.uuid4()) + ":1"

    async with async_session_factory() as db:
        db.add(VaultSyncOperation(
            owner_user_id=user.id,
            vault_id=vault.vault_id,
            operation_id=operation_id,
            operation_kind="upsert",
            request_fingerprint=b"\x04" * 32,
            record_id=uuid.uuid4(),
            base_version=None,
            record_version=1,
            change_seq=1,
            status="applied",
            result_format_version=1,
            result_created_at_ms=1700000000001,
            result_updated_at_ms=1700000000001,
            result_deleted_at_ms=None,
            completed_at_ms=1700000000002,
        ))
        await db.commit()

        db.add(VaultSyncOperation(
            owner_user_id=user.id,
            vault_id=vault.vault_id,
            operation_id=operation_id,
            operation_kind="upsert",
            request_fingerprint=b"\x05" * 32,
            record_id=uuid.uuid4(),
            base_version=None,
            record_version=1,
            status="applied",
            change_seq=2,
            completed_at_ms=1700000000003,
        ))
        with pytest.raises(IntegrityError):
            await db.flush()
        await db.rollback()

    async with async_session_factory() as db:
        result = await db.execute(
            select(VaultSyncOperation).where(
                VaultSyncOperation.owner_user_id == user.id,
                VaultSyncOperation.vault_id == vault_id,
                VaultSyncOperation.operation_id == operation_id,
            )
        )
        stored = result.scalar_one()
        assert stored.request_fingerprint == b"\x04" * 32
        assert stored.status == "applied"
        assert stored.change_seq == 1


@pytest.mark.asyncio
async def test_sync_change_sequence_and_owner_constraints() -> None:
    vault_id = uuid.uuid4()
    user, vault = await create_user_and_vault(vault_id)

    async with async_session_factory() as db:
        db.add(VaultSyncState(
            owner_user_id=user.id,
            vault_id=vault_id,
            last_change_seq=2,
            updated_at_ms=1700000000003,
        ))
        db.add(VaultSyncChange(
            owner_user_id=user.id,
            vault_id=vault_id,
            change_seq=1,
            operation_id="upsert:1",
            record_id=uuid.uuid4(),
            kind="upsert",
            base_version=None,
            record_version=1,
            format_version=1,
            created_at_ms=1700000000001,
            updated_at_ms=1700000000001,
            deleted_at_ms=None,
            ciphertext=synthetic_ciphertext(),
        ))
        db.add(VaultSyncChange(
            owner_user_id=user.id,
            vault_id=vault_id,
            change_seq=2,
            operation_id="delete:2",
            record_id=uuid.uuid4(),
            kind="delete",
            base_version=1,
            record_version=2,
            format_version=None,
            created_at_ms=None,
            updated_at_ms=None,
            deleted_at_ms=1700000000002,
            ciphertext=None,
            retained_until_ms=1702592000000,
            purge_eligible_at_ms=1702592000000,
        ))
        await db.commit()

    async with async_session_factory() as db:
        ordered = await db.execute(
            select(VaultSyncChange.change_seq)
            .where(VaultSyncChange.vault_id == vault_id)
            .order_by(VaultSyncChange.change_seq)
        )
        assert ordered.scalars().all() == [1, 2]

        db.add(VaultSyncChange(
            owner_user_id=uuid.uuid4(),
            vault_id=vault_id,
            change_seq=3,
            operation_id="upsert:3",
            record_id=uuid.uuid4(),
            kind="upsert",
            base_version=2,
            record_version=3,
            format_version=1,
            created_at_ms=1700000000004,
            updated_at_ms=1700000000004,
            deleted_at_ms=None,
            ciphertext=synthetic_ciphertext(),
        ))
        with pytest.raises(IntegrityError):
            await db.flush()
        await db.rollback()


@pytest.mark.asyncio
async def test_sync_vault_cascade_deletes_derived_rows() -> None:
    vault_id = uuid.uuid4()
    user, vault = await create_user_and_vault(vault_id)

    async with async_session_factory() as db:
        db.add(VaultSyncState(
            owner_user_id=user.id,
            vault_id=vault_id,
            last_change_seq=0,
            updated_at_ms=1700000000000,
        ))
        db.add(VaultSyncOperation(
            owner_user_id=user.id,
            vault_id=vault_id,
            operation_id="delete:test",
            operation_kind="delete",
            request_fingerprint=b"\x06" * 32,
            record_id=uuid.uuid4(),
            base_version=1,
            record_version=2,
            status="not_found",
            completed_at_ms=1700000000001,
        ))
        await db.commit()
        await db.delete(vault)
        await db.commit()

    async with async_session_factory() as db:
        state = await db.execute(select(VaultSyncState).where(VaultSyncState.vault_id == vault_id))
        operation = await db.execute(select(VaultSyncOperation).where(VaultSyncOperation.vault_id == vault_id))
        assert state.scalar_one_or_none() is None
        assert operation.scalar_one_or_none() is None
