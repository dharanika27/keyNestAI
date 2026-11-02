"""Persist the original delete base version for exact tombstone retries.

Revision ID: 0004_milestone_3_2
Revises: 0003_milestone_3_2
Create Date: 2026-10-26
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0004_milestone_3_2"
down_revision: Union[str, None] = "0003_milestone_3_2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    columns = {column["name"] for column in inspector.get_columns("vault_records")}
    if "delete_base_version" not in columns:
        op.add_column("vault_records", sa.Column("delete_base_version", sa.BigInteger(), nullable=True))
    op.drop_constraint("ck_vault_records_state", "vault_records", type_="check")
    op.create_check_constraint(
        "ck_vault_records_state",
        "vault_records",
        "(NOT tombstone AND format_version = 1 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 41 AND 1048576 AND deleted_at_ms IS NULL AND delete_base_version IS NULL AND delete_idempotency_key IS NULL) OR "
        "(tombstone AND format_version IS NULL AND ciphertext IS NULL AND deleted_at_ms IS NOT NULL AND delete_base_version IS NOT NULL AND delete_base_version >= 1 AND delete_idempotency_key IS NOT NULL)",
    )


def downgrade() -> None:
    op.drop_constraint("ck_vault_records_state", "vault_records", type_="check")
    op.create_check_constraint(
        "ck_vault_records_state",
        "vault_records",
        "(NOT tombstone AND format_version = 1 AND ciphertext IS NOT NULL AND octet_length(ciphertext) BETWEEN 41 AND 1048576 AND deleted_at_ms IS NULL AND delete_idempotency_key IS NULL) OR "
        "(tombstone AND format_version IS NULL AND ciphertext IS NULL AND deleted_at_ms IS NOT NULL AND delete_idempotency_key IS NOT NULL)",
    )
    op.drop_column("vault_records", "delete_base_version")
