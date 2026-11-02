"""Create the Milestone 3.0 migration baseline.

Revision ID: 0001_milestone_3_0
Revises: none
Create Date: 2026-10-24

This milestone has no application tables. The revision deliberately performs
no schema operations; later milestones will add models and revisions.
"""

from typing import Sequence, Union


revision: str = "0001_milestone_3_0"
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """No application schema exists in Milestone 3.0."""


def downgrade() -> None:
    """No application schema exists to remove in Milestone 3.0."""
