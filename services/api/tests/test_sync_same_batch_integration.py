"""Same-batch sync push regression tests against PostgreSQL.

Covers several operations on the same record inside one /sync/push request,
and the operation-ledger semantics behind them.

Contract under test (implemented behavior; see services/api/README.md):
- One result per operation, in request order. Each operation is judged against
  the state produced by the operations before it in the same batch.
- Applied operations write one ledger row (status "applied") and one change.
- Operations rejected by business rules (conflict, not_found) write one ledger
  row with their status and no change. Replays of a stored operation return its
  original result and write nothing new.
- A duplicate operation ID inside one batch rejects the whole batch with 422.
- Accepted operations commit even when other operations in the batch conflict.
- An internal failure (not a business rejection) rolls back the whole batch.

Requires the dedicated development database (docker compose up -d).
"""

import base64
import uuid

import pytest
from httpx import AsyncClient
from sqlalchemy import select, update

from app.api import vaults as vaults_module
from app.api.vaults import BIGINT_MAX
from app.db import async_session_factory
from app.models import VaultRecord, VaultSyncChange, VaultSyncOperation, VaultSyncState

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


def payload_bytes(marker: int) -> str:
    return b64(bytes([marker]) * 41)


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


def create_op(operation_id: str, record_id: uuid.UUID, marker: int) -> dict:
    return {
        "operation_id": operation_id, "kind": "upsert", "record_id": str(record_id),
        "base_version": None, "record_version": 1, "format_version": 1,
        "created_at_ms": CREATED_AT, "updated_at_ms": CREATED_AT,
        "ciphertext_b64": payload_bytes(marker),
    }


def update_op(operation_id: str, record_id: uuid.UUID, base_version: int, marker: int) -> dict:
    return {
        "operation_id": operation_id, "kind": "upsert", "record_id": str(record_id),
        "base_version": base_version, "record_version": base_version + 1, "format_version": 1,
        "created_at_ms": CREATED_AT, "updated_at_ms": CREATED_AT + base_version,
        "ciphertext_b64": payload_bytes(marker),
    }


def delete_op(operation_id: str, record_id: uuid.UUID, base_version: int) -> dict:
    return {
        "operation_id": operation_id, "kind": "delete", "record_id": str(record_id),
        "base_version": base_version, "record_version": base_version + 1,
        "deleted_at_ms": CREATED_AT + 500 + base_version,
    }


async def push_batch(client: AsyncClient, token: str, vault_id: uuid.UUID, operations: list[dict]):
    return await client.post(
        f"/api/v1/vaults/{vault_id}/sync/push",
        headers=auth(token),
        json={"operations": operations},
    )


async def canonical(vault_id: uuid.UUID, record_id: uuid.UUID) -> VaultRecord | None:
    async with async_session_factory() as session:
        result = await session.execute(
            select(VaultRecord).where(VaultRecord.vault_id == vault_id, VaultRecord.record_id == record_id)
        )
        row = result.scalar_one_or_none()
        if row is not None:
            session.expunge(row)
        return row


async def change_rows(vault_id: uuid.UUID) -> list[VaultSyncChange]:
    async with async_session_factory() as session:
        result = await session.execute(
            select(VaultSyncChange).where(VaultSyncChange.vault_id == vault_id).order_by(VaultSyncChange.change_seq)
        )
        rows = list(result.scalars().all())
        for row in rows:
            session.expunge(row)
        return rows


async def ledger_rows(vault_id: uuid.UUID) -> list[VaultSyncOperation]:
    async with async_session_factory() as session:
        result = await session.execute(select(VaultSyncOperation).where(VaultSyncOperation.vault_id == vault_id))
        rows = list(result.scalars().all())
        for row in rows:
            session.expunge(row)
        return rows


async def change_snapshot(vault_id: uuid.UUID) -> list[tuple]:
    return [
        (change.change_seq, change.operation_id, change.record_id, change.kind, change.record_version, change.ciphertext)
        for change in await change_rows(vault_id)
    ]


async def ledger_snapshot(vault_id: uuid.UUID) -> list[tuple]:
    return sorted(
        (row.operation_id, row.status, row.change_seq, row.record_version)
        for row in await ledger_rows(vault_id)
    )


async def last_change_seq(vault_id: uuid.UUID) -> int:
    async with async_session_factory() as session:
        result = await session.execute(select(VaultSyncState.last_change_seq).where(VaultSyncState.vault_id == vault_id))
        return int(result.scalar_one_or_none() or 0)


async def assert_ledger(vault_id: uuid.UUID, expected: dict[str, tuple[str, int | None]]) -> None:
    """Exactly one ledger row per expected operation, with the expected status and sequence.

    Also fails if the vault has any ledger row that is not expected.
    """
    rows = {row.operation_id: row for row in await ledger_rows(vault_id)}
    assert set(rows) == set(expected), f"ledger operation IDs {sorted(rows)} != expected {sorted(expected)}"
    for operation_id, (status, change_seq) in expected.items():
        assert rows[operation_id].status == status, operation_id
        assert rows[operation_id].change_seq == change_seq, operation_id


async def assert_log_consistent(vault_id: uuid.UUID, expected_last_seq: int | None = None) -> None:
    """Invariants that must hold after every push, regardless of outcome."""
    changes = await change_rows(vault_id)
    ledger = await ledger_rows(vault_id)
    seqs = [change.change_seq for change in changes]

    assert seqs == list(range(1, len(seqs) + 1)), "change sequences must be unique, contiguous, and ordered"
    expected_seq = len(seqs) if expected_last_seq is None else expected_last_seq
    assert await last_change_seq(vault_id) == expected_seq

    applied = [row for row in ledger if row.status == "applied"]
    assert {row.operation_id for row in applied} == {change.operation_id for change in changes}, \
        "exactly the applied operations have changes; no rejected operation has one"
    by_operation = {change.operation_id: change for change in changes}
    for row in applied:
        change = by_operation[row.operation_id]
        assert change.change_seq == row.change_seq
        assert change.record_version == row.record_version
    for row in ledger:
        if row.status != "applied":
            assert row.change_seq is None

    for change in changes:
        latest = [other for other in changes if other.record_id == change.record_id]
        record = await canonical(vault_id, change.record_id)
        assert record is not None
        assert record.version == latest[-1].record_version
        assert record.tombstone == (latest[-1].kind == "delete")


@pytest.mark.asyncio
async def test_create_update_update_chains_versions_within_one_batch(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("c-1", record_id, 1),
        update_op("u-1", record_id, 1, 2),
        update_op("u-2", record_id, 2, 3),
    ])

    assert response.status_code == 200
    results = response.json()["results"]
    assert [(r["operation_id"], r["status"], r["record_version"], r["change_seq"]) for r in results] == [
        ("c-1", "applied", 1, 1),
        ("u-1", "applied", 2, 2),
        ("u-2", "applied", 3, 3),
    ]
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 3 and record.ciphertext == bytes([3]) * 41
    assert [c.record_version for c in await change_rows(vault_id)] == [1, 2, 3]
    await assert_ledger(vault_id, {"c-1": ("applied", 1), "u-1": ("applied", 2), "u-2": ("applied", 3)})
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_stale_update_after_update_in_same_batch_conflicts_without_a_change(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("c-1", record_id, 1),
        update_op("u-1", record_id, 1, 2),
        update_op("u-stale", record_id, 1, 9),
    ])

    assert response.status_code == 409
    results = response.json()["results"]
    assert [r["status"] for r in results] == ["applied", "applied", "conflict"]
    assert results[2]["record_version"] == 2
    assert results[2]["change_seq"] is None
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 2 and record.ciphertext == bytes([2]) * 41
    assert len(await change_rows(vault_id)) == 2
    await assert_ledger(vault_id, {
        "c-1": ("applied", 1), "u-1": ("applied", 2), "u-stale": ("conflict", None),
    })
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_second_create_of_same_record_id_in_batch_conflicts(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("c-first", record_id, 1),
        create_op("c-second", record_id, 7),
    ])

    assert response.status_code == 409
    results = response.json()["results"]
    assert [r["status"] for r in results] == ["applied", "conflict"]
    assert results[1]["record_version"] == 1
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 1 and record.ciphertext == bytes([1]) * 41
    assert len(await change_rows(vault_id)) == 1
    await assert_ledger(vault_id, {"c-first": ("applied", 1), "c-second": ("conflict", None)})
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_repeated_delete_in_batch_after_tombstone_conflicts(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("c-1", record_id, 1),
        update_op("u-1", record_id, 1, 2),
        delete_op("d-1", record_id, 2),
        delete_op("d-again", record_id, 2),
    ])

    assert response.status_code == 409
    results = response.json()["results"]
    assert [r["status"] for r in results] == ["applied", "applied", "applied", "conflict"]
    assert results[3]["record_version"] == 3
    record = await canonical(vault_id, record_id)
    assert record is not None and record.tombstone is True and record.version == 3
    assert [c.kind for c in await change_rows(vault_id)] == ["upsert", "upsert", "delete"]
    await assert_ledger(vault_id, {
        "c-1": ("applied", 1), "u-1": ("applied", 2), "d-1": ("applied", 3), "d-again": ("conflict", None),
    })
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_update_before_create_in_batch_is_not_found_and_is_not_reordered(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        update_op("u-early", record_id, 1, 5),
        create_op("c-late", record_id, 1),
    ])

    assert response.status_code == 409
    results = response.json()["results"]
    assert [r["status"] for r in results] == ["not_found", "applied"]
    assert results[0]["change_seq"] is None
    assert results[1]["change_seq"] == 1
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 1 and record.ciphertext == bytes([1]) * 41
    await assert_ledger(vault_id, {"u-early": ("not_found", None), "c-late": ("applied", 1)})
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_replay_of_create_after_later_updates_in_a_batch_returns_original_result(client: AsyncClient) -> None:
    # The same operation ID cannot appear twice in one batch (422), so the
    # replay is sent in a later batch, after another batch has advanced the record.
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    first = await push_batch(client, token, vault_id, [create_op("c-1", record_id, 1), update_op("u-1", record_id, 1, 2)])
    assert first.status_code == 200

    replay = await push_batch(client, token, vault_id, [create_op("c-1", record_id, 1), update_op("u-2", record_id, 2, 3)])

    assert replay.status_code == 200
    results = replay.json()["results"]
    assert [(r["operation_id"], r["status"]) for r in results] == [("c-1", "already_applied"), ("u-2", "applied")]
    assert results[0]["change_seq"] == 1 and results[0]["record_version"] == 1
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 3
    assert len(await change_rows(vault_id)) == 3
    await assert_ledger(vault_id, {"c-1": ("applied", 1), "u-1": ("applied", 2), "u-2": ("applied", 3)})
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_duplicate_operation_id_in_one_batch_rejects_the_whole_batch(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("same-id", uuid.uuid4(), 1),
        create_op("same-id", uuid.uuid4(), 2),
    ])

    assert response.status_code == 422
    assert await change_rows(vault_id) == []
    assert await ledger_rows(vault_id) == []
    assert await last_change_seq(vault_id) == 0


@pytest.mark.asyncio
async def test_conflicts_do_not_block_later_independent_operations_or_leave_sequence_gaps(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    first_record, second_record = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("r1-create", first_record, 1),
        create_op("r1-duplicate", first_record, 2),
        create_op("r2-create", second_record, 3),
    ])

    assert response.status_code == 409
    results = response.json()["results"]
    assert [(r["status"], r["change_seq"]) for r in results] == [("applied", 1), ("conflict", None), ("applied", 2)]
    assert (await canonical(vault_id, second_record)).version == 1
    await assert_ledger(vault_id, {
        "r1-create": ("applied", 1), "r1-duplicate": ("conflict", None), "r2-create": ("applied", 2),
    })
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_mixed_batch_across_two_records_keeps_per_record_versions_and_contiguous_sequences(client: AsyncClient) -> None:
    token = await login(client)
    vault_id = uuid.uuid4()
    record_a, record_b = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    response = await push_batch(client, token, vault_id, [
        create_op("a-1", record_a, 1),
        create_op("b-1", record_b, 2),
        update_op("a-2", record_a, 1, 3),
        delete_op("b-2", record_b, 1),
        update_op("a-3", record_a, 2, 4),
    ])

    assert response.status_code == 200
    results = response.json()["results"]
    assert [(r["status"], r["change_seq"]) for r in results] == [
        ("applied", 1), ("applied", 2), ("applied", 3), ("applied", 4), ("applied", 5),
    ]
    assert (await canonical(vault_id, record_a)).version == 3
    assert (await canonical(vault_id, record_b)).tombstone is True
    await assert_ledger(vault_id, {
        "a-1": ("applied", 1), "b-1": ("applied", 2), "a-2": ("applied", 3),
        "b-2": ("applied", 4), "a-3": ("applied", 5),
    })
    await assert_log_consistent(vault_id)


# --- Partial-failure contract: retries, replays, and fingerprint reuse ---


@pytest.mark.asyncio
async def test_identical_batch_retry_after_partial_failure_is_idempotent(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    batch = [
        create_op("c-1", record_id, 1),
        update_op("u-bad", record_id, 9, 2),
        update_op("u-missing", uuid.uuid4(), 1, 3),
    ]

    first = await push_batch(client, token, vault_id, batch)
    assert first.status_code == 409
    assert [r["status"] for r in first.json()["results"]] == ["applied", "conflict", "not_found"]
    before = await ledger_snapshot(vault_id)
    changes_before = await change_snapshot(vault_id)

    retry = await push_batch(client, token, vault_id, batch)

    assert retry.status_code == 409
    results = retry.json()["results"]
    assert [(r["operation_id"], r["status"]) for r in results] == [
        ("c-1", "already_applied"), ("u-bad", "conflict"), ("u-missing", "not_found"),
    ]
    assert results[0]["change_seq"] == 1 and results[0]["record_version"] == 1
    assert await ledger_snapshot(vault_id) == before
    assert await change_snapshot(vault_id) == changes_before
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_reusing_an_applied_operation_id_with_another_payload_conflicts_and_leaves_the_original(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("c-1", record_id, 1)])).status_code == 200
    before = await ledger_snapshot(vault_id)

    reused = await push_batch(client, token, vault_id, [create_op("c-1", record_id, 9)])

    assert reused.status_code == 409
    assert [r["status"] for r in reused.json()["results"]] == ["conflict"]
    assert await ledger_snapshot(vault_id) == before
    record = await canonical(vault_id, record_id)
    assert record is not None and record.ciphertext == bytes([1]) * 41
    await assert_log_consistent(vault_id)


# --- Internal failure: the whole batch is rolled back ---


@pytest.mark.asyncio
async def test_internal_failure_mid_batch_rolls_back_the_whole_batch(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = await login(client)
    vault_id, first_record, second_record = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)

    original = vaults_module.canonical_operation_fingerprint
    calls = {"count": 0}

    def fail_on_second_operation(operation):
        calls["count"] += 1
        if calls["count"] == 2:
            raise RuntimeError("synthetic internal failure")
        return original(operation)

    monkeypatch.setattr(vaults_module, "canonical_operation_fingerprint", fail_on_second_operation)
    with pytest.raises(RuntimeError, match="synthetic internal failure"):
        await push_batch(client, token, vault_id, [
            create_op("a-1", first_record, 1),
            create_op("b-1", second_record, 2),
        ])
    monkeypatch.undo()

    assert await canonical(vault_id, first_record) is None
    assert await canonical(vault_id, second_record) is None
    assert await change_rows(vault_id) == []
    assert await ledger_rows(vault_id) == []
    assert await last_change_seq(vault_id) == 0


# --- Sequence exhaustion: rejected operations must still have a ledger result ---


async def _exhaust_sequence(vault_id: uuid.UUID) -> None:
    async with async_session_factory() as session:
        await session.execute(
            update(VaultSyncState)
            .where(VaultSyncState.vault_id == vault_id)
            .values(last_change_seq=BIGINT_MAX)
        )
        await session.commit()


@pytest.mark.asyncio
async def test_create_rejected_by_sequence_exhaustion_is_conflict_and_recorded(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, seeded_record, blocked_record = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("seed", seeded_record, 1)])).status_code == 200
    await _exhaust_sequence(vault_id)

    response = await push_batch(client, token, vault_id, [create_op("blocked", blocked_record, 2)])

    assert response.status_code == 409
    assert [r["status"] for r in response.json()["results"]] == ["conflict"]
    assert await canonical(vault_id, blocked_record) is None
    assert len(await change_rows(vault_id)) == 1
    await assert_ledger(vault_id, {"seed": ("applied", 1), "blocked": ("conflict", None)})
    await assert_log_consistent(vault_id, expected_last_seq=BIGINT_MAX)


@pytest.mark.asyncio
async def test_update_rejected_by_sequence_exhaustion_is_conflict_and_recorded(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("seed", record_id, 1)])).status_code == 200
    await _exhaust_sequence(vault_id)

    response = await push_batch(client, token, vault_id, [update_op("blocked-update", record_id, 1, 2)])

    assert response.status_code == 409
    assert [r["status"] for r in response.json()["results"]] == ["conflict"]
    record = await canonical(vault_id, record_id)
    assert record is not None and record.version == 1 and record.ciphertext == bytes([1]) * 41
    await assert_ledger(vault_id, {"seed": ("applied", 1), "blocked-update": ("conflict", None)})
    await assert_log_consistent(vault_id, expected_last_seq=BIGINT_MAX)


@pytest.mark.asyncio
async def test_delete_rejected_by_sequence_exhaustion_is_conflict_and_recorded(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id = uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("seed", record_id, 1)])).status_code == 200
    await _exhaust_sequence(vault_id)

    response = await push_batch(client, token, vault_id, [delete_op("blocked-delete", record_id, 1)])

    assert response.status_code == 409
    assert [r["status"] for r in response.json()["results"]] == ["conflict"]
    record = await canonical(vault_id, record_id)
    assert record is not None and record.tombstone is False
    await assert_ledger(vault_id, {"seed": ("applied", 1), "blocked-delete": ("conflict", None)})
    await assert_log_consistent(vault_id, expected_last_seq=BIGINT_MAX)


# --- Stored rejection results: what the ledger records and what a replay returns ---


async def ledger_by_id(vault_id: uuid.UUID) -> dict[str, VaultSyncOperation]:
    return {row.operation_id: row for row in await ledger_rows(vault_id)}


@pytest.mark.asyncio
async def test_rejection_ledger_rows_store_the_fields_observed_at_rejection(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id, missing_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("c-1", record_id, 1)])).status_code == 200

    response = await push_batch(client, token, vault_id, [
        create_op("c-dup", record_id, 7),
        update_op("u-bad", record_id, 9, 2),
        update_op("u-missing", missing_id, 1, 3),
    ])

    assert response.status_code == 409
    rows = await ledger_by_id(vault_id)

    dup = rows["c-dup"]
    assert (dup.status, dup.change_seq, dup.base_version, dup.record_version) == ("conflict", None, None, 1)
    assert (dup.result_format_version, dup.result_created_at_ms, dup.result_updated_at_ms) == (1, CREATED_AT, CREATED_AT)
    assert dup.result_deleted_at_ms is None
    assert dup.completed_at_ms == CREATED_AT

    bad = rows["u-bad"]
    assert (bad.status, bad.change_seq, bad.base_version, bad.record_version) == ("conflict", None, 9, 1)
    assert bad.completed_at_ms == CREATED_AT + 9

    missing = rows["u-missing"]
    assert (missing.status, missing.change_seq, missing.base_version) == ("not_found", None, 1)
    assert missing.record_version is None
    assert (missing.result_format_version, missing.result_created_at_ms, missing.result_updated_at_ms) == (None, None, None)
    assert missing.result_deleted_at_ms is None
    assert missing.completed_at_ms == CREATED_AT + 1

    await assert_ledger(vault_id, {
        "c-1": ("applied", 1), "c-dup": ("conflict", None), "u-bad": ("conflict", None), "u-missing": ("not_found", None),
    })
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_replay_keeps_the_stored_status_and_reports_current_canonical_fields(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id, later_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("c-1", record_id, 1)])).status_code == 200
    assert (await push_batch(client, token, vault_id, [
        create_op("c-dup", record_id, 7),
        update_op("u-missing", later_id, 1, 3),
    ])).status_code == 409
    rows_before = await ledger_snapshot(vault_id)

    # The record advances, and the record that was missing is created later.
    assert (await push_batch(client, token, vault_id, [update_op("u-advance", record_id, 1, 2)])).status_code == 200
    assert (await push_batch(client, token, vault_id, [create_op("c-later", later_id, 5)])).status_code == 200

    replay = await push_batch(client, token, vault_id, [
        create_op("c-dup", record_id, 7),
        update_op("u-missing", later_id, 1, 3),
    ])

    assert replay.status_code == 409
    results = {r["operation_id"]: r for r in replay.json()["results"]}
    # The stored status is final: a rejected operation ID is never re-evaluated.
    assert results["c-dup"]["status"] == "conflict"
    assert results["c-dup"]["record_version"] == 2
    assert results["c-dup"]["ciphertext_b64"] == payload_bytes(2)
    assert results["u-missing"]["status"] == "not_found"
    assert results["u-missing"]["record_version"] == 1
    # Replays write nothing, so the stored rows are unchanged.
    assert [row for row in await ledger_snapshot(vault_id) if row[0] in ("c-dup", "u-missing")] == \
        [row for row in rows_before if row[0] in ("c-dup", "u-missing")]
    await assert_log_consistent(vault_id)


@pytest.mark.asyncio
async def test_sequence_exhaustion_ledger_rows_store_rejection_fields_and_replay_stays_rejected(client: AsyncClient) -> None:
    token = await login(client)
    vault_id, record_id, blocked_create_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    await create_vault(client, token, vault_id)
    assert (await push_batch(client, token, vault_id, [create_op("seed", record_id, 1)])).status_code == 200
    await _exhaust_sequence(vault_id)

    first = await push_batch(client, token, vault_id, [
        update_op("blocked-update", record_id, 1, 2),
        create_op("blocked-create", blocked_create_id, 3),
    ])
    assert first.status_code == 409
    assert [r["status"] for r in first.json()["results"]] == ["conflict", "conflict"]

    rows = await ledger_by_id(vault_id)
    update_row = rows["blocked-update"]
    assert (update_row.status, update_row.change_seq, update_row.base_version, update_row.record_version) == ("conflict", None, 1, 1)
    assert (update_row.result_format_version, update_row.result_created_at_ms) == (1, CREATED_AT)
    assert update_row.completed_at_ms == CREATED_AT + 1
    create_row = rows["blocked-create"]
    assert (create_row.status, create_row.change_seq, create_row.base_version, create_row.record_version) == ("conflict", None, None, None)
    assert (create_row.result_format_version, create_row.result_created_at_ms) == (None, None)
    assert create_row.completed_at_ms == CREATED_AT

    before = await ledger_snapshot(vault_id)
    replay = await push_batch(client, token, vault_id, [update_op("blocked-update", record_id, 1, 2)])

    assert replay.status_code == 409
    assert [r["status"] for r in replay.json()["results"]] == ["conflict"]
    assert await ledger_snapshot(vault_id) == before
    assert len(await change_rows(vault_id)) == 1
    await assert_log_consistent(vault_id, expected_last_seq=BIGINT_MAX)
