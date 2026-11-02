import asyncio
import sys
from functools import lru_cache

from pydantic import SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

if sys.platform == "win32":
    # psycopg3's async mode cannot run on Python's default Windows event
    # loop (ProactorEventLoop) — it requires a SelectorEventLoop. This must
    # be set before any event loop is created. app.config is the earliest
    # shared import across every entry point that eventually opens a DB
    # connection — the real `uvicorn` process (via app.db), pytest (via
    # app.main -> app.db), and the standalone `alembic` CLI (via
    # alembic/env.py, which does not import app.db at all) — so it is set
    # here rather than duplicated in each of them.
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())


class Settings(BaseSettings):
    """Backend configuration loaded from environment variables / a local
    .env file (never committed — see .gitignore).

    Per docs/crypto-design.md §5 and CLAUDE.md §5.3, nothing in this
    settings object may ever be a key capable of decrypting vault
    content. The JWT signing key authenticates account sessions only; it
    cannot decrypt vault data. There is intentionally no default for
    `database_url` or `jwt_signing_key`: missing configuration fails
    startup rather than silently falling back to an insecure value.
    """

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    environment: str = "development"
    database_url: str
    jwt_signing_key: SecretStr
    access_token_lifetime_seconds: int = 900
    refresh_token_lifetime_days: int = 30

    @field_validator("jwt_signing_key")
    @classmethod
    def validate_jwt_signing_key(cls, value: SecretStr) -> SecretStr:
        if len(value.get_secret_value().encode("utf-8")) < 32:
            raise ValueError("JWT_SIGNING_KEY must contain at least 32 bytes")
        return value

    @field_validator("access_token_lifetime_seconds")
    @classmethod
    def validate_access_token_lifetime(cls, value: int) -> int:
        if not 1 <= value <= 900:
            raise ValueError("Access tokens must expire within 15 minutes")
        return value

    @field_validator("refresh_token_lifetime_days")
    @classmethod
    def validate_refresh_token_lifetime(cls, value: int) -> int:
        if not 1 <= value <= 365:
            raise ValueError("Refresh tokens must expire within one year")
        return value


@lru_cache
def get_settings() -> Settings:
    return Settings()
