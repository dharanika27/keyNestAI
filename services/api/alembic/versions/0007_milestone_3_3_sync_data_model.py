"""Add owner-scoped sync operations, state, and immutable change log.

Revision ID: 0007_milestone_3_3
Revises: 0006_milestone_3_2
Create Date: 2026-10-26
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0007_milestone_3_3"
down_revision: Union[str, None] = "0006_milestone_3_2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "vault_sync_operations",
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("vault_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("operation_id", sa.String(length=512), nullable=False),
        sa.Column("operation_kind", sa.String(length=16), nullable=False),
        sa.Column("request_fingerprint", postgresql.BYTEA(), nullable=False),
        sa.Column("record_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("base_version", sa.BigInteger(), nullable=True),
        sa.Column("record_version", sa.BigInteger(), nullable=True),
        sa.Column("change_seq", sa.BigInteger(), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("result_format_version", sa.SmallInteger(), nullable=True),
        sa.Column("result_created_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("result_updated_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("result_deleted_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("completed_at_ms", sa.BigInteger(), nullable=False),
        sa.Column("retained_until_ms", sa.BigInteger(), nullable=True),
        sa.PrimaryKeyConstraint("owner_user_id", "vault_id", "operation_id", name="pk_vault_sync_operations"),
        sa.ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_operations_vault_owner",
        ),
        sa.CheckConstraint("octet_length(request_fingerprint) = 32", name="ck_vault_sync_operations_fingerprint_length"),
        sa.CheckConstraint("operation_kind IN ('upsert', 'delete')", name="ck_vault_sync_operations_kind"),
        sa.CheckConstraint("status IN ('applied', 'already_applied', 'conflict', 'not_found')", name="ck_vault_sync_operations_status"),
        sa.CheckConstraint("base_version IS NULL OR base_version >= 1", name="ck_vault_sync_operations_base_version"),
        sa.CheckConstraint("record_version IS NULL OR record_version >= 1", name="ck_vault_sync_operations_record_version"),
        sa.CheckConstraint("change_seq IS NULL OR change_seq >= 1", name="ck_vault_sync_operations_change_seq"),
        sa.CheckConstraint("completed_at_ms >= 0 AND (retained_until_ms IS NULL OR retained_until_ms >= 0)", name="ck_vault_sync_operations_retention"),
    )
    op.create_index(
        "ix_vault_sync_operations_owner_vault_completed",
        "vault_sync_operations",
        ["owner_user_id", "vault_id", "completed_at_ms"],
    )

    op.create_table(
        "vault_sync_state",
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("vault_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("last_change_seq", sa.BigInteger(), nullable=False, server_default="0"),
        sa.Column("updated_at_ms", sa.BigInteger(), nullable=False),
        sa.PrimaryKeyConstraint("owner_user_id", "vault_id", name="pk_vault_sync_state"),
        sa.ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_state_vault_owner",
        ),
        sa.CheckConstraint("last_change_seq >= 0", name="ck_vault_sync_state_last_sequence"),
        sa.CheckConstraint("updated_at_ms >= 0", name="ck_vault_sync_state_updated_epoch_ms"),
    )

    op.create_table(
        "vault_sync_changes",
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("vault_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("change_seq", sa.BigInteger(), nullable=False),
        sa.Column("operation_id", sa.String(length=512), nullable=False),
        sa.Column("record_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("kind", sa.String(length=16), nullable=False),
        sa.Column("base_version", sa.BigInteger(), nullable=True),
        sa.Column("record_version", sa.BigInteger(), nullable=False),
        sa.Column("format_version", sa.SmallInteger(), nullable=True),
        sa.Column("created_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("updated_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("deleted_at_ms", sa.BigInteger(), nullable=True),
        sa.Column("ciphertext", postgresql.BYTEA(), nullable=True),
        sa.Column("device_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("retained_until_ms", sa.BigInteger(), nullable=True),
        sa.Column("purge_eligible_at_ms", sa.BigInteger(), nullable=True),
        sa.PrimaryKeyConstraint("vault_id", "change_seq", name="pk_vault_sync_changes"),
        sa.ForeignKeyConstraint(
            ["vault_id", "owner_user_id"],
            ["vaults.vault_id", "vaults.owner_user_id"],
            ondelete="CASCADE",
            name="fk_vault_sync_changes_vault_owner",
        ),
        sa.CheckConstraint("change_seq >= 1 AND change_seq <= 9223372036854775807", name="ck_vault_sync_changes_sequence"),
        sa.CheckConstraint("kind IN ('upsert', 'delete')", name="ck_vault_sync_changes_kind"),
        sa.CheckConstraint("record_version >= 1", name="ck_vault_sync_changes_record_version"),
        sa.CheckConstraint("base_version IS NULL OR base_version >= 1", name="ck_vault_sync_changes_base_version"),
        sa.CheckConstraint(
            "(kind = 'upsert' AND format_version = 1 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 41 AND 1048576 AND created_at_ms IS NOT NULL AND updated_at_ms IS NOT NULL AND deleted_at_ms IS NULL) OR "
            "(kind = 'delete' AND format_version IS NULL AND ciphertext IS NULL AND created_at_ms IS NULL AND updated_at_ms IS NULL AND deleted_at_ms IS NOT NULL)",
            name="ck_vault_sync_changes_state",
        ),
        sa.CheckConstraint("retained_until_ms IS NULL OR retained_until_ms >= 0", name="ck_vault_sync_changes_retained_until"),
        sa.CheckConstraint("purge_eligible_at_ms IS NULL OR purge_eligible_at_ms >= 0", name="ck_vault_sync_changes_purge_eligible"),
    )
    op.create_index("ix_vault_sync_changes_owner_vault_seq", "vault_sync_changes", ["owner_user_id", "vault_id", "change_seq"])
    op.create_index("ix_vault_sync_changes_vault_record_seq", "vault_sync_changes", ["vault_id", "record_id", "change_seq"])


def downgrade() -> None:
    op.drop_index("ix_vault_sync_changes_vault_record_seq", table_name="vault_sync_changes")
    op.drop_index("ix_vault_sync_changes_owner_vault_seq", table_name="vault_sync_changes")
    op.drop_table("vault_sync_changes")
    op.drop_table("vault_sync_state")
    op.drop_index("ix_vault_sync_operations_owner_vault_completed", table_name="vault_sync_operations")
    op.drop_table("vault_sync_operations")
