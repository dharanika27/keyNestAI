"""Add owner-scoped vault metadata and persistent encrypted record tombstones.

Revision ID: 0003_milestone_3_2
Revises: 0002_account_auth
Create Date: 2026-10-26
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0003_milestone_3_2"
down_revision: Union[str, None] = "0002_account_auth"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


BIGINT_MAX = (1 << 63) - 1


def upgrade() -> None:
    op.create_table(
        "vaults",
        sa.Column("vault_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("format_version", sa.SmallInteger(), nullable=False),
        sa.Column("kdf_salt", postgresql.BYTEA(), nullable=False),
        sa.Column("kdf_tier", sa.String(length=32), nullable=False),
        sa.Column("wrapped_vault_key", postgresql.BYTEA(), nullable=False),
        sa.Column("created_at_ms", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("vault_id"),
        sa.ForeignKeyConstraint(["owner_user_id"], ["users.id"], ondelete="CASCADE"),
        sa.CheckConstraint("format_version = 1", name="ck_vaults_format_version_v1"),
        sa.CheckConstraint("octet_length(kdf_salt) = 16", name="ck_vaults_kdf_salt_length"),
        sa.CheckConstraint("octet_length(wrapped_vault_key) = 73", name="ck_vaults_wrapped_key_length"),
        sa.CheckConstraint("kdf_tier IN ('desktop_moderate', 'mobile_constrained')", name="ck_vaults_kdf_tier"),
        sa.CheckConstraint("created_at_ms >= 0 AND created_at_ms <= 9223372036854775807", name="ck_vaults_created_epoch_ms"),
    )
    op.create_index("ix_vaults_owner_user_id", "vaults", ["owner_user_id"])

    op.create_table(
        "vault_records",
        sa.Column("vault_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("record_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("version", sa.BigInteger(), nullable=False),
        sa.Column("format_version", sa.SmallInteger(), nullable=True),
        sa.Column("created_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("updated_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("deleted_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("tombstone", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("ciphertext", postgresql.BYTEA(), nullable=True),
        sa.Column("delete_idempotency_key", postgresql.UUID(as_uuid=True), nullable=True),
        sa.PrimaryKeyConstraint("vault_id", "record_id"),
        sa.ForeignKeyConstraint(["vault_id"], ["vaults.vault_id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["owner_user_id"], ["users.id"], ondelete="CASCADE"),
        sa.CheckConstraint("version >= 1 AND version <= 9223372036854775807", name="ck_vault_records_version"),
        sa.CheckConstraint("created_at_ms >= 0 AND created_at_ms <= 9223372036854775807", name="ck_vault_records_created_epoch_ms"),
        sa.CheckConstraint("updated_at_ms >= 0 AND updated_at_ms <= 9223372036854775807", name="ck_vault_records_updated_epoch_ms"),
        sa.CheckConstraint("deleted_at_ms IS NULL OR deleted_at_ms >= 0", name="ck_vault_records_deleted_epoch_ms"),
        sa.CheckConstraint(
            "(NOT tombstone AND format_version = 1 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 41 AND 1048576 AND deleted_at_ms IS NULL AND delete_idempotency_key IS NULL) OR "
            "(tombstone AND format_version IS NULL AND ciphertext IS NULL AND deleted_at_ms IS NOT NULL AND delete_idempotency_key IS NOT NULL)",
            name="ck_vault_records_state",
        ),
    )
    op.create_index(
        "ix_vault_records_owner_vault_updated_record",
        "vault_records",
        ["owner_user_id", "vault_id", "updated_at_ms", "record_id"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_vault_records_owner_vault_updated_record", table_name="vault_records")
    op.drop_table("vault_records")
    op.drop_index("ix_vaults_owner_user_id", table_name="vaults")
    op.drop_table("vaults")
