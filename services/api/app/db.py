from collections.abc import AsyncGenerator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings

settings = get_settings()

# connect_timeout: fail fast (seconds) rather than hang indefinitely if the
# database is unreachable (e.g. the dev Postgres container isn't running) —
# both for a clearer local dev-loop and so a real deployment doesn't wedge
# a request indefinitely on a dead connection attempt.
engine = create_async_engine(
    settings.database_url,
    pool_pre_ping=True,
    connect_args={"connect_timeout": 5},
)
async_session_factory = async_sessionmaker(engine, expire_on_commit=False)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI dependency yielding a request-scoped session.

    Each request gets its own session/transaction — this is what makes the
    compare-and-swap record writes added in Milestone 3.2 atomic under
    concurrent requests. See packages/shared/src/vault/repository.ts's
    saveRecordIfVersionMatches JSDoc for the atomicity contract this
    backend must preserve.
    """
    async with async_session_factory() as session:
        yield session
