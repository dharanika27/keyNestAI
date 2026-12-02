"""Add per-device identity and device-scoped refresh tokens.

Revision ID: 0008_milestone_6_1
Revises: 0007_milestone_3_3
Create Date: 2026-11-02
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql


revision: str = "0008_milestone_6_1"
down_revision: Union[str, None] = "0007_milestone_3_3"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "devices",
        sa.Column("owner_user_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("device_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("label", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("owner_user_id", "device_id"),
        sa.ForeignKeyConstraint(["owner_user_id"], ["users.id"], ondelete="CASCADE"),
    )

    # Nullable and additive: existing refresh tokens (issued before this migration, or
    # issued to a client that does not send a device_id) keep working exactly as before,
    # revocable only in bulk via logout. Only tokens tied to a device_id gain independent,
    # per-device revocation.
    op.add_column(
        "refresh_tokens",
        sa.Column("device_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    # Composite FK to (devices.owner_user_id, devices.device_id), not just device_id alone.
    # This is the structural guarantee behind "a device cannot be impersonated across
    # accounts": a refresh token's device_id can only ever resolve to a device row owned by
    # that same token's own user_id. Postgres's default MATCH SIMPLE means a NULL device_id
    # is exempt from the constraint, preserving the nullable/backward-compatible case above.
    op.create_foreign_key(
        "refresh_tokens_user_device_fkey",
        "refresh_tokens",
        "devices",
        ["user_id", "device_id"],
        ["owner_user_id", "device_id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_refresh_tokens_device_id", "refresh_tokens", ["device_id"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_refresh_tokens_device_id", table_name="refresh_tokens")
    op.drop_constraint("refresh_tokens_user_device_fkey", "refresh_tokens", type_="foreignkey")
    op.drop_column("refresh_tokens", "device_id")
    op.drop_table("devices")
