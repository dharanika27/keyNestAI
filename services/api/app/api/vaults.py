import base64
import binascii
import hashlib
import hmac
import json
import re
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from slowapi.util import get_remote_address
from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import current_active_user
from app.config import get_settings
from app.db import get_db
from app.rate_limit import limiter
from app.models import User, Vault, VaultRecord, VaultSyncChange, VaultSyncOperation, VaultSyncState

router = APIRouter(prefix="/api/v1/vaults", tags=["vaults"])

UUIDV4_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
BIGINT_MAX = (1 << 63) - 1
MAX_CIPHERTEXT_BYTES = 1_048_576


def validate_uuid_v4(value: str) -> uuid.UUID:
    if not UUIDV4_RE.fullmatch(value):
        raise ValueError("Invalid UUIDv4")
    return uuid.UUID(value)


def validate_epoch_ms(value: int) -> int:
    if value < 0 or value > BIGINT_MAX:
        raise ValueError("Invalid epoch milliseconds")
    return value


def encoded_base64_limit(decoded_maximum: int) -> int:
    return 4 * ((decoded_maximum + 2) // 3)


ENCODED_CIPHERTEXT_MAX_LENGTH = encoded_base64_limit(MAX_CIPHERTEXT_BYTES)


def validate_base64(value: str, minimum: int, maximum: int) -> bytes:
    if len(value) > encoded_base64_limit(maximum):
        raise ValueError("Invalid Base64 length")
    if not value or "=" in value[:-2] or not value.isascii():
        raise ValueError("Invalid Base64")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid Base64") from exc
    if len(decoded) < minimum or len(decoded) > maximum:
        raise ValueError("Invalid byte length")
    if base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError("Base64 must be canonical padded RFC 4648")
    return decoded


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CreateVaultRequest(StrictModel):
    id: uuid.UUID
    format_version: StrictInt = Field(default=1, ge=1, le=1)
    kdf_salt_b64: str
    kdf_tier: Literal["desktop_moderate", "mobile_constrained"]
    wrapped_vault_key_b64: str
    created_at_ms: StrictInt

    @field_validator("id", mode="before")
    @classmethod
    def validate_id(cls, value: object) -> object:
        if not isinstance(value, str) or not UUIDV4_RE.fullmatch(value):
            raise ValueError("Invalid UUIDv4")
        return value

    @field_validator("created_at_ms")
    @classmethod
    def validate_created(cls, value: int) -> int:
        return validate_epoch_ms(value)

    @field_validator("kdf_salt_b64")
    @classmethod
    def validate_salt(cls, value: str) -> str:
        validate_base64(value, 16, 16)
        return value

    @field_validator("wrapped_vault_key_b64")
    @classmethod
    def validate_wrapped_key(cls, value: str) -> str:
        validate_base64(value, 73, 73)
        return value


class VaultResponse(StrictModel):
    id: uuid.UUID
    format_version: Literal[1]
    kdf_salt_b64: str
    kdf_tier: Literal["desktop_moderate", "mobile_constrained"]
    wrapped_vault_key_b64: str
    created_at_ms: int


class VaultDiscoveryResponse(StrictModel):
    id: uuid.UUID
    format_version: Literal[1]
    kdf_tier: Literal["desktop_moderate", "mobile_constrained"]
    created_at_ms: int


class RecordCreateRequest(StrictModel):
    id: uuid.UUID
    format_version: StrictInt = Field(default=1, ge=1, le=1)
    created_at_ms: StrictInt
    updated_at_ms: StrictInt
    ciphertext_b64: str = Field(max_length=ENCODED_CIPHERTEXT_MAX_LENGTH)

    @field_validator("id", mode="before")
    @classmethod
    def validate_record_id(cls, value: object) -> object:
        if not isinstance(value, str) or not UUIDV4_RE.fullmatch(value):
            raise ValueError("Invalid UUIDv4")
        return value

    @field_validator("created_at_ms", "updated_at_ms")
    @classmethod
    def validate_times(cls, value: int) -> int:
        return validate_epoch_ms(value)

    @field_validator("ciphertext_b64")
    @classmethod
    def validate_ciphertext(cls, value: str) -> str:
        validate_base64(value, 41, MAX_CIPHERTEXT_BYTES)
        return value


class RecordUpdateRequest(StrictModel):
    base_version: StrictInt = Field(ge=1, le=BIGINT_MAX)
    format_version: StrictInt = Field(default=1, ge=1, le=1)
    updated_at_ms: StrictInt
    ciphertext_b64: str = Field(max_length=ENCODED_CIPHERTEXT_MAX_LENGTH)

    @field_validator("updated_at_ms")
    @classmethod
    def validate_updated(cls, value: int) -> int:
        return validate_epoch_ms(value)

    @field_validator("ciphertext_b64")
    @classmethod
    def validate_ciphertext(cls, value: str) -> str:
        validate_base64(value, 41, MAX_CIPHERTEXT_BYTES)
        return value


class DeleteRequest(StrictModel):
    base_version: StrictInt = Field(ge=1, le=BIGINT_MAX)
    idempotency_key: uuid.UUID
    deleted_at_ms: StrictInt

    @field_validator("idempotency_key", mode="before")
    @classmethod
    def validate_key(cls, value: object) -> object:
        if not isinstance(value, str) or not UUIDV4_RE.fullmatch(value):
            raise ValueError("Invalid UUIDv4")
        return value

    @field_validator("deleted_at_ms")
    @classmethod
    def validate_deleted(cls, value: int) -> int:
        return validate_epoch_ms(value)


class RecordResponse(StrictModel):
    id: uuid.UUID
    vault_id: uuid.UUID
    version: int
    created_at_ms: int
    updated_at_ms: int
    format_version: Literal[1]
    ciphertext_b64: str


class TombstoneResponse(StrictModel):
    id: uuid.UUID
    vault_id: uuid.UUID
    version: int
    created_at_ms: int
    updated_at_ms: int
    deleted_at_ms: int
    tombstone: Literal[True] = True


class RecordListResponse(StrictModel):
    items: list[RecordResponse | TombstoneResponse]
    next_cursor: str | None


class SyncUpsertOperation(StrictModel):
    operation_id: str = Field(min_length=1, max_length=512)
    kind: Literal["upsert"]
    record_id: uuid.UUID
    base_version: StrictInt | None = Field(default=None, ge=1, le=BIGINT_MAX)
    record_version: StrictInt = Field(ge=1, le=BIGINT_MAX)
    format_version: Literal[1] = 1
    created_at_ms: StrictInt
    updated_at_ms: StrictInt
    ciphertext_b64: str = Field(max_length=ENCODED_CIPHERTEXT_MAX_LENGTH)

    @field_validator("operation_id")
    @classmethod
    def validate_operation_id(cls, value: str) -> str:
        if value.strip() != value or any(ord(char) < 33 or ord(char) > 126 for char in value):
            raise ValueError("Invalid operation ID")
        return value

    @field_validator("record_id", mode="before")
    @classmethod
    def validate_upsert_record_id(cls, value: object) -> object:
        if not isinstance(value, str) or not UUIDV4_RE.fullmatch(value):
            raise ValueError("Invalid UUIDv4")
        return value

    @field_validator("created_at_ms", "updated_at_ms")
    @classmethod
    def validate_upsert_times(cls, value: int) -> int:
        return validate_epoch_ms(value)

    @field_validator("ciphertext_b64")
    @classmethod
    def validate_upsert_ciphertext(cls, value: str) -> str:
        validate_base64(value, 41, MAX_CIPHERTEXT_BYTES)
        return value


class SyncDeleteOperation(StrictModel):
    operation_id: str = Field(min_length=1, max_length=512)
    kind: Literal["delete"]
    record_id: uuid.UUID
    base_version: StrictInt = Field(ge=1, le=BIGINT_MAX)
    record_version: StrictInt = Field(ge=2, le=BIGINT_MAX)
    deleted_at_ms: StrictInt

    @field_validator("operation_id")
    @classmethod
    def validate_operation_id(cls, value: str) -> str:
        if value.strip() != value or any(ord(char) < 33 or ord(char) > 126 for char in value):
            raise ValueError("Invalid operation ID")
        return value

    @field_validator("record_id", mode="before")
    @classmethod
    def validate_delete_record_id(cls, value: object) -> object:
        if not isinstance(value, str) or not UUIDV4_RE.fullmatch(value):
            raise ValueError("Invalid UUIDv4")
        return value

    @field_validator("deleted_at_ms")
    @classmethod
    def validate_delete_time(cls, value: int) -> int:
        return validate_epoch_ms(value)


SyncOperation = SyncUpsertOperation | SyncDeleteOperation


class SyncPushRequest(StrictModel):
    operations: list[Annotated[SyncOperation, Field(discriminator="kind")]] = Field(min_length=1, max_length=100)

    @field_validator("operations")
    @classmethod
    def validate_unique_operation_ids(cls, operations: list[SyncOperation]) -> list[SyncOperation]:
        operation_ids = [operation.operation_id for operation in operations]
        if len(operation_ids) != len(set(operation_ids)):
            raise ValueError("Duplicate operation ID in batch")
        return operations


class SyncPushResult(StrictModel):
    operation_id: str
    status: Literal["applied", "already_applied", "conflict", "not_found"]
    record_version: int | None = None
    change_seq: int | None = None
    format_version: Literal[1] | None = None
    created_at_ms: int | None = None
    updated_at_ms: int | None = None
    deleted_at_ms: int | None = None
    ciphertext_b64: str | None = None


class SyncPushResponse(StrictModel):
    results: list[SyncPushResult]


class SyncPullChange(StrictModel):
    change_seq: int
    operation_id: str
    record_id: uuid.UUID
    version: int
    base_version: int | None = None
    kind: Literal["upsert", "delete"]
    format_version: Literal[1] | None = None
    created_at_ms: int | None = None
    updated_at_ms: int | None = None
    deleted_at_ms: int | None = None
    ciphertext_b64: str | None = None


class SyncPullResponse(StrictModel):
    snapshot_seq: int
    cursor: str
    changes: list[SyncPullChange]
    has_more: bool
    end_of_stream: bool


def encode_sync_cursor(owner_user_id: uuid.UUID, vault_id: uuid.UUID, sequence: int) -> str:
    payload = json.dumps(
        {"v": 1, "o": str(owner_user_id), "x": str(vault_id), "s": sequence},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    ).encode("ascii")
    signature = hmac.new(
        get_settings().jwt_signing_key.get_secret_value().encode("utf-8"),
        b"keynest-sync-cursor\0" + payload,
        hashlib.sha256,
    ).digest()
    encoded_payload = base64.urlsafe_b64encode(payload).rstrip(b"=")
    encoded_signature = base64.urlsafe_b64encode(signature).rstrip(b"=")
    return (encoded_payload + b"." + encoded_signature).decode("ascii")


async def owner_vault(db: AsyncSession, user_id: uuid.UUID, vault_id: uuid.UUID) -> Vault:
    result = await db.execute(select(Vault).where(Vault.owner_user_id == user_id, Vault.vault_id == vault_id))
    vault = result.scalar_one_or_none()
    if vault is None:
        raise HTTPException(status_code=404, detail="Resource not found")
    return vault


def canonical_operation_fingerprint(operation: SyncUpsertOperation | SyncDeleteOperation) -> bytes:
    payload = operation.model_dump(mode="json", exclude_none=True)
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    return hashlib.sha256(canonical).digest()


def canonical_ciphertext(row: VaultRecord) -> str | None:
    if row.tombstone or row.ciphertext is None:
        return None
    return base64.b64encode(row.ciphertext).decode("ascii")


def stored_operation_result(row: VaultSyncOperation, change: VaultSyncChange | None, canonical: VaultRecord | None) -> SyncPushResult:
    status = "already_applied" if row.status == "applied" else row.status
    result = SyncPushResult(
        operation_id=row.operation_id,
        status=status,
        record_version=row.record_version,
        change_seq=row.change_seq,
        format_version=row.result_format_version,
        created_at_ms=row.result_created_at_ms,
        updated_at_ms=row.result_updated_at_ms,
        deleted_at_ms=row.result_deleted_at_ms,
    )
    if change is not None and row.status == "applied":
        result.record_version = change.record_version
        result.format_version = change.format_version
        result.created_at_ms = change.created_at_ms
        result.updated_at_ms = change.updated_at_ms
        result.deleted_at_ms = change.deleted_at_ms
        if change.ciphertext is not None:
            result.ciphertext_b64 = base64.b64encode(change.ciphertext).decode("ascii")
    elif canonical is not None and status in ("conflict", "not_found"):
        result.record_version = canonical.version
        result.format_version = 1 if not canonical.tombstone else None
        result.created_at_ms = canonical.created_at_ms
        result.updated_at_ms = canonical.updated_at_ms
        result.deleted_at_ms = canonical.deleted_at_ms if canonical.tombstone else None
        result.ciphertext_b64 = canonical_ciphertext(canonical)
    return result


def conflict_result(operation: SyncUpsertOperation | SyncDeleteOperation, row: VaultRecord | None) -> SyncPushResult:
    status: Literal["conflict", "not_found"] = "not_found" if row is None else "conflict"
    result = SyncPushResult(operation_id=operation.operation_id, status=status)
    if row is None:
        return result
    result.record_version = row.version
    result.format_version = 1 if not row.tombstone else None
    result.created_at_ms = row.created_at_ms
    result.updated_at_ms = row.updated_at_ms
    result.deleted_at_ms = row.deleted_at_ms if row.tombstone else None
    result.ciphertext_b64 = canonical_ciphertext(row)
    return result


# Per-user sync limits. Process-local memory storage, the same documented
# single-worker restriction as the auth limiter (docs/security-review-milestone-3.1.md).
SYNC_PUSH_RATE_LIMIT = "60/minute"
SYNC_PULL_RATE_LIMIT = "120/minute"
# Up to 100 operations per batch, each at most ~1.4 MiB encoded, so a fixed
# total body cap is needed. Larger batches must be split by the client.
SYNC_PUSH_MAX_BODY_BYTES = 16 * 1024 * 1024
# A legacy record body holds one ciphertext (at most ENCODED_CIPHERTEXT_MAX_LENGTH
# characters) plus small JSON fields, so 2 MiB leaves ample headroom.
LEGACY_RECORD_MAX_BODY_BYTES = 2 * 1024 * 1024
# Applied separately to create, update, and delete: slowapi keys buckets by route,
# so each route has its own per-user budget (at most 3 x this rate per user).
LEGACY_RECORD_WRITE_RATE_LIMIT = "60/minute"


async def bind_user_rate_limit_key(request: Request, user: User = Depends(current_active_user)) -> User:
    """Authenticates the caller and records a per-user key for sync rate limiting.

    Runs after current_active_user, so unauthenticated requests are rejected
    before any rate-limit bucket is consumed. The key holds only the internal
    user UUID, never a token or credential.
    """
    request.state.user_rate_limit_key = f"user:{user.id}"
    return user


def user_rate_limit_key(request: Request) -> str:
    key = getattr(request.state, "user_rate_limit_key", None)
    return key if key is not None else get_remote_address(request)


def legacy_operation_id(kind: str, record_id: uuid.UUID, record_version: int) -> str:
    return f"legacy:{kind}:{record_id}:{record_version}"


async def lock_sync_state(db: AsyncSession, owner_user_id: uuid.UUID, vault_id: uuid.UUID, observed_at_ms: int) -> VaultSyncState:
    await db.execute(
        insert(VaultSyncState).values(
            owner_user_id=owner_user_id,
            vault_id=vault_id,
            last_change_seq=0,
            updated_at_ms=observed_at_ms,
        ).on_conflict_do_nothing(index_elements=["owner_user_id", "vault_id"])
    )
    result = await db.execute(
        select(VaultSyncState)
        .where(VaultSyncState.owner_user_id == owner_user_id, VaultSyncState.vault_id == vault_id)
        .with_for_update()
    )
    return result.scalar_one()


async def append_sync_change(
    db: AsyncSession,
    state: VaultSyncState,
    *,
    owner_user_id: uuid.UUID,
    vault_id: uuid.UUID,
    operation_id: str,
    record_id: uuid.UUID,
    kind: Literal["upsert", "delete"],
    base_version: int | None,
    record_version: int,
    format_version: int | None,
    created_at_ms: int | None,
    updated_at_ms: int | None,
    deleted_at_ms: int | None,
    ciphertext: bytes | None,
) -> int:
    """Allocates the next change sequence and appends the change row.

    Must be called only while holding the VaultSyncState row lock obtained
    from lock_sync_state, in the same transaction as the canonical record
    mutation. The caller is responsible for rollback on any exception.
    """
    if state.last_change_seq >= BIGINT_MAX:
        raise HTTPException(status_code=409, detail="Record conflict")
    next_seq = state.last_change_seq + 1
    db.add(VaultSyncChange(
        owner_user_id=owner_user_id,
        vault_id=vault_id,
        change_seq=next_seq,
        operation_id=operation_id,
        record_id=record_id,
        kind=kind,
        base_version=base_version,
        record_version=record_version,
        format_version=format_version,
        created_at_ms=created_at_ms,
        updated_at_ms=updated_at_ms,
        deleted_at_ms=deleted_at_ms,
        ciphertext=ciphertext,
    ))
    state.last_change_seq = next_seq
    state.updated_at_ms = updated_at_ms if updated_at_ms is not None else deleted_at_ms
    return next_seq


def sequence_exhausted_ledger_row(
    owner_user_id: uuid.UUID,
    vault_id: uuid.UUID,
    operation: SyncUpsertOperation | SyncDeleteOperation,
    fingerprint: bytes,
    canonical_row: VaultRecord | None,
) -> VaultSyncOperation:
    """Ledger row for an operation rejected because the vault's sequence space is exhausted.

    Written so that a retry of the same operation is recognized as a replay of
    this rejection rather than being evaluated again as if it were new.
    """
    is_delete = isinstance(operation, SyncDeleteOperation)
    return VaultSyncOperation(
        owner_user_id=owner_user_id,
        vault_id=vault_id,
        operation_id=operation.operation_id,
        operation_kind="delete" if is_delete else "upsert",
        request_fingerprint=fingerprint,
        record_id=operation.record_id,
        base_version=operation.base_version,
        record_version=canonical_row.version if canonical_row is not None else None,
        change_seq=None,
        status="conflict",
        result_format_version=1 if canonical_row is not None and not canonical_row.tombstone else None,
        result_created_at_ms=canonical_row.created_at_ms if canonical_row is not None else None,
        result_updated_at_ms=canonical_row.updated_at_ms if canonical_row is not None else None,
        result_deleted_at_ms=canonical_row.deleted_at_ms if canonical_row is not None and canonical_row.tombstone else None,
        completed_at_ms=operation.deleted_at_ms if is_delete else operation.updated_at_ms,
    )


@router.post("/{vault_id}/sync/push", response_model=SyncPushResponse)
@limiter.limit(lambda *_args, **_kwargs: SYNC_PUSH_RATE_LIMIT, key_func=user_rate_limit_key)
async def push_sync_operations(
    request: Request,
    vault_id: str,
    payload: SyncPushRequest,
    http_response: Response,
    user: User = Depends(bind_user_rate_limit_key),
    db: AsyncSession = Depends(get_db),
) -> SyncPushResponse:
    try:
        parsed_vault_id = validate_uuid_v4(vault_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None

    await owner_vault(db, user.id, parsed_vault_id)

    state_insert = insert(VaultSyncState).values(
        owner_user_id=user.id,
        vault_id=parsed_vault_id,
        last_change_seq=0,
        updated_at_ms=max(
            (operation.updated_at_ms if isinstance(operation, SyncUpsertOperation) else operation.deleted_at_ms)
            for operation in payload.operations
        ),
    ).on_conflict_do_nothing(index_elements=["owner_user_id", "vault_id"])
    await db.execute(state_insert)

    state_result = await db.execute(
        select(VaultSyncState)
        .where(VaultSyncState.owner_user_id == user.id, VaultSyncState.vault_id == parsed_vault_id)
        .with_for_update()
    )
    state = state_result.scalar_one()
    results: list[SyncPushResult] = []
    has_conflict = False

    try:
        for operation in payload.operations:
            fingerprint = canonical_operation_fingerprint(operation)
            replay_result = await db.execute(
                select(VaultSyncOperation).where(
                    VaultSyncOperation.owner_user_id == user.id,
                    VaultSyncOperation.vault_id == parsed_vault_id,
                    VaultSyncOperation.operation_id == operation.operation_id,
                )
            )
            stored = replay_result.scalar_one_or_none()
            if stored is not None:
                if stored.request_fingerprint != fingerprint:
                    canonical_row_result = await db.execute(
                        select(VaultRecord).where(
                            VaultRecord.owner_user_id == user.id,
                            VaultRecord.vault_id == parsed_vault_id,
                            VaultRecord.record_id == operation.record_id,
                        )
                    )
                    result = conflict_result(operation, canonical_row_result.scalar_one_or_none())
                    result.status = "conflict"
                    has_conflict = True
                    results.append(result)
                    continue

                canonical_row_result = await db.execute(
                    select(VaultRecord).where(
                        VaultRecord.owner_user_id == user.id,
                        VaultRecord.vault_id == parsed_vault_id,
                        VaultRecord.record_id == stored.record_id,
                    )
                )
                change_result = None
                if stored.change_seq is not None:
                    change_row_result = await db.execute(
                        select(VaultSyncChange).where(
                            VaultSyncChange.vault_id == parsed_vault_id,
                            VaultSyncChange.change_seq == stored.change_seq,
                        )
                    )
                    change_result = change_row_result.scalar_one_or_none()
                result = stored_operation_result(stored, change_result, canonical_row_result.scalar_one_or_none())
                if result.status == "conflict" or result.status == "not_found":
                    has_conflict = True
                results.append(result)
                continue

            row_result = await db.execute(
                select(VaultRecord).where(
                    VaultRecord.owner_user_id == user.id,
                    VaultRecord.vault_id == parsed_vault_id,
                    VaultRecord.record_id == operation.record_id,
                )
            )
            canonical_row = row_result.scalar_one_or_none()

            if isinstance(operation, SyncUpsertOperation):
                ciphertext = validate_base64(operation.ciphertext_b64, 41, MAX_CIPHERTEXT_BYTES)
                if operation.base_version is None:
                    if operation.record_version != 1:
                        result = conflict_result(operation, canonical_row)
                        has_conflict = True
                        results.append(result)
                        db.add(VaultSyncOperation(
                            owner_user_id=user.id,
                            vault_id=parsed_vault_id,
                            operation_id=operation.operation_id,
                            operation_kind="upsert",
                            request_fingerprint=fingerprint,
                            record_id=operation.record_id,
                            base_version=None,
                            record_version=canonical_row.version if canonical_row is not None else None,
                            change_seq=None,
                            status=result.status,
                            result_format_version=1 if canonical_row is not None and not canonical_row.tombstone else None,
                            result_created_at_ms=canonical_row.created_at_ms if canonical_row is not None else None,
                            result_updated_at_ms=canonical_row.updated_at_ms if canonical_row is not None else None,
                            result_deleted_at_ms=canonical_row.deleted_at_ms if canonical_row is not None and canonical_row.tombstone else None,
                            completed_at_ms=operation.updated_at_ms,
                        ))
                        continue
                    if canonical_row is not None:
                        result = conflict_result(operation, canonical_row)
                        has_conflict = True
                        results.append(result)
                        db.add(VaultSyncOperation(
                            owner_user_id=user.id,
                            vault_id=parsed_vault_id,
                            operation_id=operation.operation_id,
                            operation_kind="upsert",
                            request_fingerprint=fingerprint,
                            record_id=operation.record_id,
                            base_version=None,
                            record_version=canonical_row.version,
                            change_seq=None,
                            status="conflict",
                            result_format_version=1 if not canonical_row.tombstone else None,
                            result_created_at_ms=canonical_row.created_at_ms,
                            result_updated_at_ms=canonical_row.updated_at_ms,
                            result_deleted_at_ms=canonical_row.deleted_at_ms if canonical_row.tombstone else None,
                            completed_at_ms=operation.updated_at_ms,
                        ))
                        continue
                    if state.last_change_seq >= BIGINT_MAX:
                        result = conflict_result(operation, canonical_row)
                        result.status = "conflict"
                        has_conflict = True
                        results.append(result)
                        db.add(sequence_exhausted_ledger_row(user.id, parsed_vault_id, operation, fingerprint, None))
                        continue
                    new_record = VaultRecord(
                        vault_id=parsed_vault_id,
                        record_id=operation.record_id,
                        owner_user_id=user.id,
                        version=1,
                        format_version=1,
                        created_at_ms=operation.created_at_ms,
                        updated_at_ms=operation.updated_at_ms,
                        deleted_at_ms=None,
                        tombstone=False,
                        ciphertext=ciphertext,
                        delete_base_version=None,
                        delete_idempotency_key=None,
                    )
                    db.add(new_record)
                    await db.flush()
                    next_seq = state.last_change_seq + 1
                    change = VaultSyncChange(
                        owner_user_id=user.id,
                        vault_id=parsed_vault_id,
                        change_seq=next_seq,
                        operation_id=operation.operation_id,
                        record_id=operation.record_id,
                        kind="upsert",
                        base_version=None,
                        record_version=1,
                        format_version=1,
                        created_at_ms=operation.created_at_ms,
                        updated_at_ms=operation.updated_at_ms,
                        deleted_at_ms=None,
                        ciphertext=ciphertext,
                    )
                    db.add(change)
                    state.last_change_seq = next_seq
                    state.updated_at_ms = operation.updated_at_ms
                    db.add(VaultSyncOperation(
                        owner_user_id=user.id,
                        vault_id=parsed_vault_id,
                        operation_id=operation.operation_id,
                        operation_kind="upsert",
                        request_fingerprint=fingerprint,
                        record_id=operation.record_id,
                        base_version=None,
                        record_version=1,
                        change_seq=next_seq,
                        status="applied",
                        result_format_version=1,
                        result_created_at_ms=operation.created_at_ms,
                        result_updated_at_ms=operation.updated_at_ms,
                        result_deleted_at_ms=None,
                        completed_at_ms=operation.updated_at_ms,
                    ))
                    results.append(SyncPushResult(
                        operation_id=operation.operation_id,
                        status="applied",
                        record_version=1,
                        change_seq=next_seq,
                        format_version=1,
                        created_at_ms=operation.created_at_ms,
                        updated_at_ms=operation.updated_at_ms,
                        ciphertext_b64=operation.ciphertext_b64,
                    ))
                    continue

                if canonical_row is None or canonical_row.tombstone or canonical_row.version != operation.base_version or operation.record_version != operation.base_version + 1:
                    result = conflict_result(operation, canonical_row)
                    if canonical_row is None:
                        result.status = "not_found"
                    has_conflict = True
                    results.append(result)
                    db.add(VaultSyncOperation(
                        owner_user_id=user.id,
                        vault_id=parsed_vault_id,
                        operation_id=operation.operation_id,
                        operation_kind="upsert",
                        request_fingerprint=fingerprint,
                        record_id=operation.record_id,
                        base_version=operation.base_version,
                        record_version=canonical_row.version if canonical_row is not None else None,
                        change_seq=None,
                        status=result.status,
                        result_format_version=1 if canonical_row is not None and not canonical_row.tombstone else None,
                        result_created_at_ms=canonical_row.created_at_ms if canonical_row is not None else None,
                        result_updated_at_ms=canonical_row.updated_at_ms if canonical_row is not None else None,
                        result_deleted_at_ms=canonical_row.deleted_at_ms if canonical_row is not None and canonical_row.tombstone else None,
                        completed_at_ms=operation.updated_at_ms,
                    ))
                    continue

                if canonical_row.version >= BIGINT_MAX or state.last_change_seq >= BIGINT_MAX:
                    result = conflict_result(operation, canonical_row)
                    has_conflict = True
                    results.append(result)
                    db.add(sequence_exhausted_ledger_row(user.id, parsed_vault_id, operation, fingerprint, canonical_row))
                    continue
                update_result = await db.execute(
                    update(VaultRecord)
                    .where(
                        VaultRecord.owner_user_id == user.id,
                        VaultRecord.vault_id == parsed_vault_id,
                        VaultRecord.record_id == operation.record_id,
                        VaultRecord.tombstone.is_(False),
                        VaultRecord.version == operation.base_version,
                    )
                    .values(
                        version=VaultRecord.version + 1,
                        updated_at_ms=operation.updated_at_ms,
                        format_version=1,
                        ciphertext=ciphertext,
                    )
                )
                if update_result.rowcount != 1:
                    refreshed_result = await db.execute(select(VaultRecord).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == operation.record_id))
                    result = conflict_result(operation, refreshed_result.scalar_one_or_none())
                    has_conflict = True
                    results.append(result)
                    continue
                new_version = operation.base_version + 1
                next_seq = state.last_change_seq + 1
                state.last_change_seq = next_seq
                state.updated_at_ms = operation.updated_at_ms
                db.add(VaultSyncChange(
                    owner_user_id=user.id,
                    vault_id=parsed_vault_id,
                    change_seq=next_seq,
                    operation_id=operation.operation_id,
                    record_id=operation.record_id,
                    kind="upsert",
                    base_version=operation.base_version,
                    record_version=new_version,
                    format_version=1,
                    created_at_ms=canonical_row.created_at_ms,
                    updated_at_ms=operation.updated_at_ms,
                    deleted_at_ms=None,
                    ciphertext=ciphertext,
                ))
                db.add(VaultSyncOperation(
                    owner_user_id=user.id,
                    vault_id=parsed_vault_id,
                    operation_id=operation.operation_id,
                    operation_kind="upsert",
                    request_fingerprint=fingerprint,
                    record_id=operation.record_id,
                    base_version=operation.base_version,
                    record_version=new_version,
                    change_seq=next_seq,
                    status="applied",
                    result_format_version=1,
                    result_created_at_ms=canonical_row.created_at_ms,
                    result_updated_at_ms=operation.updated_at_ms,
                    result_deleted_at_ms=None,
                    completed_at_ms=operation.updated_at_ms,
                ))
                results.append(SyncPushResult(
                    operation_id=operation.operation_id,
                    status="applied",
                    record_version=new_version,
                    change_seq=next_seq,
                    format_version=1,
                    created_at_ms=canonical_row.created_at_ms,
                    updated_at_ms=operation.updated_at_ms,
                    ciphertext_b64=operation.ciphertext_b64,
                ))
                continue

            if canonical_row is None or canonical_row.tombstone or canonical_row.version != operation.base_version or operation.record_version != operation.base_version + 1:
                result = conflict_result(operation, canonical_row)
                if canonical_row is None:
                    result.status = "not_found"
                has_conflict = True
                results.append(result)
                db.add(VaultSyncOperation(
                    owner_user_id=user.id,
                    vault_id=parsed_vault_id,
                    operation_id=operation.operation_id,
                    operation_kind="delete",
                    request_fingerprint=fingerprint,
                    record_id=operation.record_id,
                    base_version=operation.base_version,
                    record_version=canonical_row.version if canonical_row is not None else None,
                    change_seq=None,
                    status=result.status,
                    result_format_version=None,
                    result_created_at_ms=canonical_row.created_at_ms if canonical_row is not None else None,
                    result_updated_at_ms=canonical_row.updated_at_ms if canonical_row is not None else None,
                    result_deleted_at_ms=canonical_row.deleted_at_ms if canonical_row is not None and canonical_row.tombstone else None,
                    completed_at_ms=operation.deleted_at_ms,
                ))
                continue

            if canonical_row.version >= BIGINT_MAX or state.last_change_seq >= BIGINT_MAX:
                result = conflict_result(operation, canonical_row)
                has_conflict = True
                results.append(result)
                db.add(sequence_exhausted_ledger_row(user.id, parsed_vault_id, operation, fingerprint, canonical_row))
                continue
            delete_result = await db.execute(
                update(VaultRecord)
                .where(
                    VaultRecord.owner_user_id == user.id,
                    VaultRecord.vault_id == parsed_vault_id,
                    VaultRecord.record_id == operation.record_id,
                    VaultRecord.tombstone.is_(False),
                    VaultRecord.version == operation.base_version,
                )
                .values(
                    version=operation.base_version + 1,
                    updated_at_ms=operation.deleted_at_ms,
                    deleted_at_ms=operation.deleted_at_ms,
                    tombstone=True,
                    format_version=None,
                    ciphertext=None,
                    delete_base_version=operation.base_version,
                    delete_idempotency_key=uuid.uuid5(uuid.NAMESPACE_URL, operation.operation_id),
                )
            )
            if delete_result.rowcount != 1:
                refreshed_result = await db.execute(select(VaultRecord).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == operation.record_id))
                result = conflict_result(operation, refreshed_result.scalar_one_or_none())
                has_conflict = True
                results.append(result)
                continue
            new_version = operation.base_version + 1
            next_seq = state.last_change_seq + 1
            state.last_change_seq = next_seq
            state.updated_at_ms = operation.deleted_at_ms
            db.add(VaultSyncChange(
                owner_user_id=user.id,
                vault_id=parsed_vault_id,
                change_seq=next_seq,
                operation_id=operation.operation_id,
                record_id=operation.record_id,
                kind="delete",
                base_version=operation.base_version,
                record_version=new_version,
                deleted_at_ms=operation.deleted_at_ms,
            ))
            db.add(VaultSyncOperation(
                owner_user_id=user.id,
                vault_id=parsed_vault_id,
                operation_id=operation.operation_id,
                operation_kind="delete",
                request_fingerprint=fingerprint,
                record_id=operation.record_id,
                base_version=operation.base_version,
                record_version=new_version,
                change_seq=next_seq,
                status="applied",
                result_format_version=None,
                result_created_at_ms=canonical_row.created_at_ms,
                result_updated_at_ms=operation.deleted_at_ms,
                result_deleted_at_ms=operation.deleted_at_ms,
                completed_at_ms=operation.deleted_at_ms,
            ))
            results.append(SyncPushResult(
                operation_id=operation.operation_id,
                status="applied",
                record_version=new_version,
                change_seq=next_seq,
                created_at_ms=canonical_row.created_at_ms,
                updated_at_ms=operation.deleted_at_ms,
                deleted_at_ms=operation.deleted_at_ms,
            ))

        await db.commit()
    except Exception:
        await db.rollback()
        raise

    if has_conflict:
        http_response.status_code = 409
    return SyncPushResponse(results=results)


@router.get("/{vault_id}/sync/pull", response_model=SyncPullResponse)
@limiter.limit(lambda *_args, **_kwargs: SYNC_PULL_RATE_LIMIT, key_func=user_rate_limit_key)
async def pull_sync_changes(
    request: Request,
    vault_id: str,
    cursor: str | None = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    user: User = Depends(bind_user_rate_limit_key),
    db: AsyncSession = Depends(get_db),
) -> SyncPullResponse:
    try:
        parsed_vault_id = validate_uuid_v4(vault_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None

    await owner_vault(db, user.id, parsed_vault_id)

    cursor_sequence = 0
    if cursor is not None:
        try:
            encoded_payload, encoded_signature = cursor.split(".", 1)
            if not encoded_payload or not encoded_signature or "." in encoded_signature:
                raise ValueError
            payload_bytes = base64.urlsafe_b64decode(encoded_payload + "=" * (-len(encoded_payload) % 4))
            signature_bytes = base64.urlsafe_b64decode(encoded_signature + "=" * (-len(encoded_signature) % 4))
            expected_signature = hmac.new(
                get_settings().jwt_signing_key.get_secret_value().encode("utf-8"),
                b"keynest-sync-cursor\0" + payload_bytes,
                hashlib.sha256,
            ).digest()
            if not hmac.compare_digest(signature_bytes, expected_signature):
                raise ValueError
            payload = json.loads(payload_bytes.decode("ascii"))
            if not isinstance(payload, dict) or set(payload) != {"v", "o", "x", "s"}:
                raise ValueError
            if payload["v"] != 1 or payload["o"] != str(user.id) or payload["x"] != str(parsed_vault_id):
                raise ValueError
            if not isinstance(payload["s"], int) or isinstance(payload["s"], bool) or payload["s"] < 0 or payload["s"] > BIGINT_MAX:
                raise ValueError
            cursor_sequence = payload["s"]
        except (ValueError, UnicodeDecodeError, json.JSONDecodeError, binascii.Error):
            raise HTTPException(status_code=400, detail="Invalid sync cursor") from None

    try:
        state_result = await db.execute(
            select(VaultSyncState.last_change_seq)
            .where(VaultSyncState.owner_user_id == user.id, VaultSyncState.vault_id == parsed_vault_id)
        )
        snapshot_seq = state_result.scalar_one_or_none()
        if snapshot_seq is None:
            snapshot_seq = 0

        if cursor_sequence > snapshot_seq:
            raise HTTPException(status_code=409, detail="Sync cursor is ahead of the current sequence")

        if cursor is not None and cursor_sequence > 0:
            minimum_result = await db.execute(
                select(VaultSyncChange.change_seq)
                .where(
                    VaultSyncChange.owner_user_id == user.id,
                    VaultSyncChange.vault_id == parsed_vault_id,
                )
                .order_by(VaultSyncChange.change_seq.asc())
                .limit(1)
            )
            minimum_seq = minimum_result.scalar_one_or_none()
            if minimum_seq is not None and cursor_sequence < minimum_seq - 1:
                raise HTTPException(status_code=410, detail="Sync cursor is outside retained history; restart reconciliation")

        rows_result = await db.execute(
            select(VaultSyncChange)
            .where(
                VaultSyncChange.owner_user_id == user.id,
                VaultSyncChange.vault_id == parsed_vault_id,
                VaultSyncChange.change_seq > cursor_sequence,
                VaultSyncChange.change_seq <= snapshot_seq,
            )
            .order_by(VaultSyncChange.change_seq.asc())
            .limit(limit + 1)
        )
        rows = rows_result.scalars().all()
        has_more = len(rows) > limit
        page_rows = rows[:limit]
        next_sequence = page_rows[-1].change_seq if page_rows else cursor_sequence

        changes: list[SyncPullChange] = []
        for row in page_rows:
            changes.append(SyncPullChange(
                change_seq=row.change_seq,
                operation_id=row.operation_id,
                record_id=row.record_id,
                version=row.record_version,
                base_version=row.base_version,
                kind=row.kind,
                format_version=row.format_version,
                created_at_ms=row.created_at_ms,
                updated_at_ms=row.updated_at_ms,
                deleted_at_ms=row.deleted_at_ms,
                ciphertext_b64=base64.b64encode(row.ciphertext).decode("ascii") if row.ciphertext is not None else None,
            ))

        end_of_stream = not has_more and snapshot_seq == next_sequence
        return SyncPullResponse(
            snapshot_seq=snapshot_seq,
            cursor=encode_sync_cursor(user.id, parsed_vault_id, next_sequence),
            changes=changes,
            has_more=has_more,
            end_of_stream=end_of_stream,
        )
    except HTTPException:
        raise
    finally:
        await db.rollback()


@router.post("", status_code=201, response_model=VaultResponse)
async def create_vault(
    payload: CreateVaultRequest,
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> VaultResponse:
    stmt = insert(Vault).values(
        vault_id=payload.id,
        owner_user_id=user.id,
        format_version=1,
        kdf_salt=validate_base64(payload.kdf_salt_b64, 16, 16),
        kdf_tier=payload.kdf_tier,
        wrapped_vault_key=validate_base64(payload.wrapped_vault_key_b64, 73, 73),
        created_at_ms=payload.created_at_ms,
    ).on_conflict_do_nothing(index_elements=["vault_id"]).returning(Vault.vault_id)
    # Read before any rollback: rollback expires ORM instances, and a lazy attribute reload
    # on an async session raises MissingGreenlet (a 500 instead of the documented 409/404).
    requesting_user_id = user.id
    result = await db.execute(stmt)
    inserted_vault_id = result.scalar_one_or_none()
    if inserted_vault_id is None:
        existing_result = await db.execute(select(Vault.owner_user_id).where(Vault.vault_id == payload.id))
        owner_id = existing_result.scalar_one_or_none()
        await db.rollback()
        if owner_id == requesting_user_id:
            raise HTTPException(status_code=409, detail="Vault conflict")
        raise HTTPException(status_code=404, detail="Resource not found")
    await db.commit()
    return VaultResponse(id=inserted_vault_id, format_version=1, kdf_salt_b64=payload.kdf_salt_b64, kdf_tier=payload.kdf_tier, wrapped_vault_key_b64=payload.wrapped_vault_key_b64, created_at_ms=payload.created_at_ms)


@router.get("", response_model=list[VaultDiscoveryResponse])
async def list_vaults(
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> list[VaultDiscoveryResponse]:
    result = await db.execute(
        select(Vault)
        .where(Vault.owner_user_id == user.id)
        .order_by(Vault.created_at_ms.asc(), Vault.vault_id.asc())
    )
    return [
        VaultDiscoveryResponse(
            id=vault.vault_id,
            format_version=1,
            kdf_tier=vault.kdf_tier,
            created_at_ms=vault.created_at_ms,
        )
        for vault in result.scalars().all()
    ]


@router.get("/{vault_id}", response_model=VaultResponse)
async def get_vault(vault_id: str, user: User = Depends(current_active_user), db: AsyncSession = Depends(get_db)) -> VaultResponse:
    try:
        parsed_vault_id = validate_uuid_v4(vault_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    vault = await owner_vault(db, user.id, parsed_vault_id)
    return VaultResponse(id=vault.vault_id, format_version=1, kdf_salt_b64=base64.b64encode(vault.kdf_salt).decode("ascii"), kdf_tier=vault.kdf_tier, wrapped_vault_key_b64=base64.b64encode(vault.wrapped_vault_key).decode("ascii"), created_at_ms=vault.created_at_ms)


@router.post("/{vault_id}/records", status_code=201, response_model=RecordResponse)
@limiter.limit(lambda *_args, **_kwargs: LEGACY_RECORD_WRITE_RATE_LIMIT, key_func=user_rate_limit_key)
async def create_record(request: Request, vault_id: str, payload: RecordCreateRequest, user: User = Depends(bind_user_rate_limit_key), db: AsyncSession = Depends(get_db)) -> RecordResponse:
    try:
        parsed_vault_id = validate_uuid_v4(vault_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    await owner_vault(db, user.id, parsed_vault_id)
    ciphertext = validate_base64(payload.ciphertext_b64, 41, MAX_CIPHERTEXT_BYTES)
    try:
        state = await lock_sync_state(db, user.id, parsed_vault_id, payload.updated_at_ms)
        stmt = insert(VaultRecord).values(
            vault_id=parsed_vault_id,
            record_id=payload.id,
            owner_user_id=user.id,
            version=1,
            format_version=1,
            created_at_ms=payload.created_at_ms,
            updated_at_ms=payload.updated_at_ms,
            tombstone=False,
            ciphertext=ciphertext,
        ).on_conflict_do_nothing(
            index_elements=["vault_id", "record_id"]
        ).returning(VaultRecord.record_id)
        result = await db.execute(stmt)
        inserted_record_id = result.scalar_one_or_none()
        if inserted_record_id is None:
            raise HTTPException(status_code=409, detail="Record conflict")
        await append_sync_change(
            db,
            state,
            owner_user_id=user.id,
            vault_id=parsed_vault_id,
            operation_id=legacy_operation_id("upsert", payload.id, 1),
            record_id=payload.id,
            kind="upsert",
            base_version=None,
            record_version=1,
            format_version=1,
            created_at_ms=payload.created_at_ms,
            updated_at_ms=payload.updated_at_ms,
            deleted_at_ms=None,
            ciphertext=ciphertext,
        )
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return RecordResponse(id=payload.id, vault_id=parsed_vault_id, version=1, created_at_ms=payload.created_at_ms, updated_at_ms=payload.updated_at_ms, format_version=1, ciphertext_b64=payload.ciphertext_b64)


@router.get("/{vault_id}/records/{record_id}")
async def get_record(vault_id: str, record_id: str, user: User = Depends(current_active_user), db: AsyncSession = Depends(get_db)) -> RecordResponse | TombstoneResponse:
    try:
        parsed_vault_id, parsed_record_id = validate_uuid_v4(vault_id), validate_uuid_v4(record_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    await owner_vault(db, user.id, parsed_vault_id)
    result = await db.execute(select(VaultRecord).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == parsed_record_id))
    row = result.scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="Resource not found")
    if row.tombstone:
        return TombstoneResponse(id=row.record_id, vault_id=row.vault_id, version=row.version, created_at_ms=row.created_at_ms, updated_at_ms=row.updated_at_ms, deleted_at_ms=row.deleted_at_ms or row.updated_at_ms)
    return RecordResponse(id=row.record_id, vault_id=row.vault_id, version=row.version, created_at_ms=row.created_at_ms, updated_at_ms=row.updated_at_ms, format_version=1, ciphertext_b64=base64.b64encode(row.ciphertext or b"").decode("ascii"))


@router.get("/{vault_id}/records", response_model=RecordListResponse)
async def list_records(vault_id: str, page_size: Annotated[str, Query()] = "100", cursor: str | None = None, user: User = Depends(current_active_user), db: AsyncSession = Depends(get_db)) -> RecordListResponse:
    try:
        parsed_vault_id = validate_uuid_v4(vault_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    if not page_size.isdigit():
        raise HTTPException(status_code=422, detail="Invalid request")
    page_size_value = int(page_size)
    if page_size_value < 1 or page_size_value > 100:
        raise HTTPException(status_code=422, detail="Invalid request")
    await owner_vault(db, user.id, parsed_vault_id)
    statement = select(VaultRecord).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id)
    if cursor:
        try:
            raw = validate_base64(cursor, 1, len(cursor))
            decoded = raw.decode("ascii")
            parts = decoded.split("|", 1)
            if len(parts) != 2 or not parts[0].isdigit():
                raise ValueError("Invalid cursor")
            cursor_time = int(parts[0])
            if cursor_time > BIGINT_MAX:
                raise ValueError("Invalid cursor")
            cursor_id = validate_uuid_v4(parts[1])
        except (UnicodeDecodeError, ValueError, binascii.Error):
            raise HTTPException(status_code=422, detail="Invalid request") from None
        statement = statement.where((VaultRecord.updated_at_ms, VaultRecord.record_id) > (cursor_time, cursor_id))
    statement = statement.order_by(VaultRecord.updated_at_ms.asc(), VaultRecord.record_id.asc()).limit(page_size_value + 1)
    result = await db.execute(statement)
    rows = result.scalars().all()
    has_more = len(rows) > page_size_value
    rows = rows[:page_size_value]
    items: list[RecordResponse | TombstoneResponse] = []
    for row in rows:
        if row.tombstone:
            items.append(TombstoneResponse(id=row.record_id, vault_id=row.vault_id, version=row.version, created_at_ms=row.created_at_ms, updated_at_ms=row.updated_at_ms, deleted_at_ms=row.deleted_at_ms or row.updated_at_ms))
        else:
            items.append(RecordResponse(id=row.record_id, vault_id=row.vault_id, version=row.version, created_at_ms=row.created_at_ms, updated_at_ms=row.updated_at_ms, format_version=1, ciphertext_b64=base64.b64encode(row.ciphertext or b"").decode("ascii")))
    next_cursor = None
    if has_more and rows:
        last = rows[-1]
        next_cursor = base64.b64encode(f"{last.updated_at_ms}|{last.record_id}".encode("ascii")).decode("ascii")
    return RecordListResponse(items=items, next_cursor=next_cursor)


@router.put("/{vault_id}/records/{record_id}", response_model=RecordResponse)
@limiter.limit(lambda *_args, **_kwargs: LEGACY_RECORD_WRITE_RATE_LIMIT, key_func=user_rate_limit_key)
async def update_record(request: Request, vault_id: str, record_id: str, payload: RecordUpdateRequest, user: User = Depends(bind_user_rate_limit_key), db: AsyncSession = Depends(get_db)) -> RecordResponse:
    try:
        parsed_vault_id, parsed_record_id = validate_uuid_v4(vault_id), validate_uuid_v4(record_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    await owner_vault(db, user.id, parsed_vault_id)
    if payload.base_version >= BIGINT_MAX:
        raise HTTPException(status_code=409, detail="Record conflict")
    ciphertext = validate_base64(payload.ciphertext_b64, 41, MAX_CIPHERTEXT_BYTES)
    try:
        state = await lock_sync_state(db, user.id, parsed_vault_id, payload.updated_at_ms)
        result = await db.execute(
            update(VaultRecord)
            .where(
                VaultRecord.owner_user_id == user.id,
                VaultRecord.vault_id == parsed_vault_id,
                VaultRecord.record_id == parsed_record_id,
                VaultRecord.tombstone.is_(False),
                VaultRecord.version == payload.base_version,
            )
            .values(version=VaultRecord.version + 1, updated_at_ms=payload.updated_at_ms, format_version=1, ciphertext=ciphertext)
        )
        if result.rowcount != 1:
            row_result = await db.execute(select(VaultRecord.record_id).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == parsed_record_id))
            exists = row_result.scalar_one_or_none() is not None
            if not exists:
                raise HTTPException(status_code=404, detail="Resource not found")
            raise HTTPException(status_code=409, detail="Record conflict")
        row_result = await db.execute(select(VaultRecord.created_at_ms).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == parsed_record_id))
        created_at_ms = row_result.scalar_one()
        new_version = payload.base_version + 1
        await append_sync_change(
            db,
            state,
            owner_user_id=user.id,
            vault_id=parsed_vault_id,
            operation_id=legacy_operation_id("upsert", parsed_record_id, new_version),
            record_id=parsed_record_id,
            kind="upsert",
            base_version=payload.base_version,
            record_version=new_version,
            format_version=1,
            created_at_ms=created_at_ms,
            updated_at_ms=payload.updated_at_ms,
            deleted_at_ms=None,
            ciphertext=ciphertext,
        )
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    return RecordResponse(id=parsed_record_id, vault_id=parsed_vault_id, version=payload.base_version + 1, created_at_ms=created_at_ms, updated_at_ms=payload.updated_at_ms, format_version=1, ciphertext_b64=payload.ciphertext_b64)


@router.delete("/{vault_id}/records/{record_id}", status_code=204)
@limiter.limit(lambda *_args, **_kwargs: LEGACY_RECORD_WRITE_RATE_LIMIT, key_func=user_rate_limit_key)
async def delete_record(request: Request, vault_id: str, record_id: str, payload: DeleteRequest, user: User = Depends(bind_user_rate_limit_key), db: AsyncSession = Depends(get_db)) -> Response:
    try:
        parsed_vault_id, parsed_record_id = validate_uuid_v4(vault_id), validate_uuid_v4(record_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Resource not found") from None
    await owner_vault(db, user.id, parsed_vault_id)
    if payload.base_version >= BIGINT_MAX:
        raise HTTPException(status_code=409, detail="Record conflict")
    try:
        state = await lock_sync_state(db, user.id, parsed_vault_id, payload.deleted_at_ms)
        result = await db.execute(
            update(VaultRecord)
            .where(
                VaultRecord.owner_user_id == user.id,
                VaultRecord.vault_id == parsed_vault_id,
                VaultRecord.record_id == parsed_record_id,
                VaultRecord.tombstone.is_(False),
                VaultRecord.version == payload.base_version,
            )
            .values(
                version=payload.base_version + 1,
                updated_at_ms=payload.deleted_at_ms,
                deleted_at_ms=payload.deleted_at_ms,
                tombstone=True,
                format_version=None,
                ciphertext=None,
                delete_base_version=payload.base_version,
                delete_idempotency_key=payload.idempotency_key,
            )
        )
        if result.rowcount == 1:
            await append_sync_change(
                db,
                state,
                owner_user_id=user.id,
                vault_id=parsed_vault_id,
                operation_id=legacy_operation_id("delete", parsed_record_id, payload.base_version + 1),
                record_id=parsed_record_id,
                kind="delete",
                base_version=payload.base_version,
                record_version=payload.base_version + 1,
                format_version=None,
                created_at_ms=None,
                updated_at_ms=None,
                deleted_at_ms=payload.deleted_at_ms,
                ciphertext=None,
            )
            await db.commit()
            return Response(status_code=204)
        row_result = await db.execute(select(VaultRecord).where(VaultRecord.owner_user_id == user.id, VaultRecord.vault_id == parsed_vault_id, VaultRecord.record_id == parsed_record_id))
        row = row_result.scalar_one_or_none()
        if row is None:
            raise HTTPException(status_code=404, detail="Resource not found")
        if row.tombstone and row.delete_base_version == payload.base_version and row.delete_idempotency_key == payload.idempotency_key:
            # Exact replay of an already-applied delete: no canonical change and no new change row.
            await db.commit()
            return Response(status_code=204)
        raise HTTPException(status_code=409, detail="Record conflict")
    except Exception:
        await db.rollback()
        raise
