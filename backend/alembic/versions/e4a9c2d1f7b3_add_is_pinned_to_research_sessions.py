"""add is_pinned column to research_sessions for cross-device pinning

Revision ID: e4a9c2d1f7b3
Revises: c1d7e4a9f2b6
Create Date: 2026-11-27 17:05:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "e4a9c2d1f7b3"
down_revision: str | None = "c1d7e4a9f2b6"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "research_sessions",
        sa.Column("is_pinned", sa.Boolean(), nullable=False, server_default=sa.false()),
    )


def downgrade() -> None:
    op.drop_column("research_sessions", "is_pinned")
