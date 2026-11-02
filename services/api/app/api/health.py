from fastapi import APIRouter, Depends
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db

router = APIRouter()


@router.get("/healthz")
async def healthz(db: AsyncSession = Depends(get_db)) -> dict[str, str]:
    """Unauthenticated liveness/readiness check. Confirms the database is
    actually reachable, not just that the process is running — a backend
    that's up but can't reach Postgres should not report healthy."""
    await db.execute(text("SELECT 1"))
    return {"status": "ok"}
