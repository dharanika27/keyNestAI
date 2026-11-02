"""Enforce vault-record owner consistency through a composite foreign key.

Revision ID: 0005_milestone_3_2
Revises: 0004_milestone_3_2
Create Date: 2026-10-26
"""

from typing import Sequence, Union

from alembic import op

revision: str = "0005_milestone_3_2"
down_revision: Union[str, None] = "0004_milestone_3_2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_unique_constraint(
        "uq_vaults_vault_owner",
        "vaults",
        ["vault_id", "owner_user_id"],
    )
    op.create_foreign_key(
        "fk_vault_records_vault_owner",
        "vault_records",
        "vaults",
        ["vault_id", "owner_user_id"],
        ["vault_id", "owner_user_id"],
        ondelete="CASCADE",
    )


def downgrade() -> None:
    op.drop_constraint("fk_vault_records_vault_owner", "vault_records", type_="foreignkey")
    op.drop_constraint("uq_vaults_vault_owner", "vaults", type_="unique")
