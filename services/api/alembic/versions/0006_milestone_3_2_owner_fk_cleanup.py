"""Remove the redundant vault-record vault-only foreign key.

Revision ID: 0006_milestone_3_2
Revises: 0005_milestone_3_2
Create Date: 2026-10-26
"""

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0006_milestone_3_2"
down_revision: Union[str, None] = "0005_milestone_3_2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    foreign_keys = inspector.get_foreign_keys("vault_records")
    if any(fk.get("name") == "vault_records_vault_id_fkey" for fk in foreign_keys):
        op.drop_constraint("vault_records_vault_id_fkey", "vault_records", type_="foreignkey")


def downgrade() -> None:
    op.create_foreign_key(
        "vault_records_vault_id_fkey",
        "vault_records",
        "vaults",
        ["vault_id"],
        ["vault_id"],
        ondelete="CASCADE",
    )
