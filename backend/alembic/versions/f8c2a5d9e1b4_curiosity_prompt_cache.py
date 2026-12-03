"""add curiosity_prompt_caches table

Revision ID: f8c2a5d9e1b4
Revises: e4a9c2d1f7b3
Create Date: 2026-12-02 16:20:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "f8c2a5d9e1b4"
down_revision: str | None = "e4a9c2d1f7b3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    if sa.inspect(op.get_bind()).has_table("curiosity_prompt_caches"):
        return
    op.create_table(
        "curiosity_prompt_caches",
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("graph_hash", sa.String(length=64), nullable=False),
        sa.Column("prompts", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("user_id"),
    )


def downgrade() -> None:
    op.drop_table("curiosity_prompt_caches", if_exists=True)
