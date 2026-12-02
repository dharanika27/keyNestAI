import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    LargeBinary,
    PrimaryKeyConstraint,
    SmallInteger,
    String,
    UniqueConstraint,
    false,
    true,
)
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from fastapi_users_db_sqlalchemy import SQLAlchemyBaseUserTableUUID


class Base(DeclarativeBase):
    """Shared declarative metadata for API database models."""


class User(SQLAlchemyBaseUserTableUUID, Base):
    __tablename__ = "users"

    is_active: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default=true(), nullable=False
    )
    is_superuser: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    is_verified: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )


class RefreshToken(Base):
    __tablename__ = "refresh_tokens"

    id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    issued_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    replaced_by_token_id: Mapped[uuid.UUID | None] = mapped_column(
        PGUUID(as_uuid=True),
        ForeignKey("refresh_tokens.id", ondelete="SET NULL"),
        nullable=True,
    )
    # Nullable: a token issued without a device_id (an older client, or a caller that never
    # sent one) is revocable only in bulk via logout, exactly as before this column existed.
    device_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), nullable=True)

    __table_args__ = (
        ForeignKeyConstraint(
            ["user_id", "device_id"],
            ["devices.owner_user_id", "devices.device_id"],
            ondelete="SET NULL",
            name="refresh_tokens_user_device_fkey",
        ),
    )


class Device(Base):
    """One (account, client-generated device identifier) pair.

    device_id is chosen and persisted by the client (apps/web/src/lib/deviceId.ts), not the
    server — it is an opaque label, not a credential. Scoping every row by owner_user_id
    means the same device_id string can be used independently, with no interference, by
    different accounts (e.g. two accounts signed into the same browser installation at
    different times) — see Milestone 6.1 notes in docs/security-test-plan.md.
    """

    __tablename__ = "devices"

    owner_user_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    device_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), nullable=False)
    label: Mapped[str | None] = mapped_column(String(255), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        PrimaryKeyConstraint("owner_user_id", "device_id"),
    )


class Vault(Base):
    __tablename__ = "vaults"

    vault_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    owner_user_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    format_version: Mapped[int] = mapped_column(SmallInteger, nullable=False)
    kdf_salt: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    kdf_tier: Mapped[str] = mapped_column(String(32), nullable=False)
    wrapped_vault_key: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    created_at_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)

    __table_args__ = (
        Index("ix_vaults_owner_user_id", "owner_user_id"),
        UniqueConstraint("vault_id", "owner_user_id", name="uq_vaults_vault_owner"),
    )


class VaultRecord(Base):
    __tablename__ = "vault_records"

    vault_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), primary_key=True
    )
    record_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    owner_user_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    version: Mapped[int] = mapped_column(BigInteger, nullable=False)
    format_version: Mapped[int | None] = mapped_column(SmallInteger, nullable=True)
    created_at_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_at_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    deleted_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    tombstone: Mapped[bool] = mapped_column(Boolean, nullable=False, server_default=false())
    ciphertext: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    delete_base_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    delete_idempotency_key: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), nullable=True)

    __table_args__ = (
        CheckConstraint("version >= 1 AND version <= 9223372036854775807", name="ck_vault_records_version"),
        Index("ix_vault_records_owner_vault_updated_record", "owner_user_id", "vault_id", "updated_at_ms", "record_id"),
        ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_records_vault_owner",
        ),
    )


class VaultSyncOperation(Base):
    __tablename__ = "vault_sync_operations"

    owner_user_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    vault_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    operation_id: Mapped[str] = mapped_column(String(512), primary_key=True)
    operation_kind: Mapped[str] = mapped_column(String(16), nullable=False)
    request_fingerprint: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    record_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), nullable=False)
    base_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    record_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    change_seq: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    result_format_version: Mapped[int | None] = mapped_column(SmallInteger, nullable=True)
    result_created_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    result_updated_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    result_deleted_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    completed_at_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    retained_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    __table_args__ = (
        CheckConstraint("octet_length(request_fingerprint) = 32", name="ck_vault_sync_operations_fingerprint_length"),
        CheckConstraint("operation_kind IN ('upsert', 'delete')", name="ck_vault_sync_operations_kind"),
        CheckConstraint("status IN ('applied', 'already_applied', 'conflict', 'not_found')", name="ck_vault_sync_operations_status"),
        CheckConstraint("base_version IS NULL OR base_version >= 1", name="ck_vault_sync_operations_base_version"),
        CheckConstraint("record_version IS NULL OR record_version >= 1", name="ck_vault_sync_operations_record_version"),
        CheckConstraint("change_seq IS NULL OR change_seq >= 1", name="ck_vault_sync_operations_change_seq"),
        CheckConstraint("completed_at_ms >= 0 AND (retained_until_ms IS NULL OR retained_until_ms >= 0)", name="ck_vault_sync_operations_retention"),
        Index("ix_vault_sync_operations_owner_vault_completed", "owner_user_id", "vault_id", "completed_at_ms"),
        ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_operations_vault_owner",
        ),
    )


class VaultSyncState(Base):
    __tablename__ = "vault_sync_state"

    owner_user_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    vault_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    last_change_seq: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0)
    updated_at_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)

    __table_args__ = (
        CheckConstraint("last_change_seq >= 0", name="ck_vault_sync_state_last_sequence"),
        CheckConstraint("updated_at_ms >= 0", name="ck_vault_sync_state_updated_epoch_ms"),
        ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_state_vault_owner",
        ),
    )


class VaultSyncChange(Base):
    __tablename__ = "vault_sync_changes"

    owner_user_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), nullable=False)
    vault_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True)
    change_seq: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    operation_id: Mapped[str] = mapped_column(String(512), nullable=False)
    record_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    base_version: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    record_version: Mapped[int] = mapped_column(BigInteger, nullable=False)
    format_version: Mapped[int | None] = mapped_column(SmallInteger, nullable=True)
    created_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    updated_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    deleted_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ciphertext: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    device_id: Mapped[uuid.UUID | None] = mapped_column(PGUUID(as_uuid=True), nullable=True)
    retained_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    purge_eligible_at_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)

    __table_args__ = (
        CheckConstraint("change_seq >= 1 AND change_seq <= 9223372036854775807", name="ck_vault_sync_changes_sequence"),
        CheckConstraint("kind IN ('upsert', 'delete')", name="ck_vault_sync_changes_kind"),
        CheckConstraint("record_version >= 1", name="ck_vault_sync_changes_record_version"),
        CheckConstraint("base_version IS NULL OR base_version >= 1", name="ck_vault_sync_changes_base_version"),
        CheckConstraint(
            "(kind = 'upsert' AND format_version = 1 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 41 AND 1048576 AND created_at_ms IS NOT NULL AND updated_at_ms IS NOT NULL AND deleted_at_ms IS NULL) OR "
            "(kind = 'delete' AND format_version IS NULL AND ciphertext IS NULL AND created_at_ms IS NULL AND updated_at_ms IS NULL AND deleted_at_ms IS NOT NULL)",
            name="ck_vault_sync_changes_state",
        ),
        CheckConstraint("retained_until_ms IS NULL OR retained_until_ms >= 0", name="ck_vault_sync_changes_retained_until"),
        CheckConstraint("purge_eligible_at_ms IS NULL OR purge_eligible_at_ms >= 0", name="ck_vault_sync_changes_purge_eligible"),
        Index("ix_vault_sync_changes_owner_vault_seq", "owner_user_id", "vault_id", "change_seq"),
        Index("ix_vault_sync_changes_vault_record_seq", "vault_id", "record_id", "change_seq"),
        ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_changes_vault_owner",
        ),
    )
