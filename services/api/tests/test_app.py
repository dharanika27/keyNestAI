"""Tests that do NOT require a reachable database — safe to run without
Docker/Postgres. These verify the app assembles and is configured
correctly; see test_health_integration.py for the live-DB health check.
"""

import pytest
from pydantic import ValidationError

from app.config import Settings, get_settings
from app.main import app


def test_healthz_route_is_registered() -> None:
    # Resolved by route *name* via FastAPI's public API rather than by
    # walking app.routes directly — the internal shape of included routers
    # is not a stable contract to depend on in a test.
    assert app.url_path_for("healthz") == "/healthz"


def test_settings_load_from_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    get_settings.cache_clear()
    monkeypatch.setenv(
        "JWT_SIGNING_KEY", "test-signing-key-that-is-at-least-32-bytes"
    )
    monkeypatch.setenv("DATABASE_URL", "postgresql+psycopg://u:p@localhost:55432/d")
    monkeypatch.setenv("ENVIRONMENT", "test")
    settings = Settings()
    assert settings.database_url == "postgresql+psycopg://u:p@localhost:55432/d"
    assert settings.environment == "test"
    assert (
        settings.jwt_signing_key.get_secret_value()
        == "test-signing-key-that-is-at-least-32-bytes"
    )


def test_settings_has_no_default_database_url() -> None:
    # DATABASE_URL must never silently fall back to something — a missing
    # value should fail configuration loading, not start the app pointed
    # at an unintended database (CLAUDE.md §15).
    field = Settings.model_fields["database_url"]
    assert field.is_required()
    assert Settings.model_fields["jwt_signing_key"].is_required()


@pytest.mark.parametrize(
    ("signing_key", "access_lifetime", "refresh_lifetime"),
    [
        ("too-short", 900, 30),
        ("x" * 32, 0, 30),
        ("x" * 32, 901, 30),
        ("x" * 32, 900, 0),
        ("x" * 32, 900, 366),
    ],
)
def test_auth_settings_reject_values_outside_security_bounds(
    signing_key: str,
    access_lifetime: int,
    refresh_lifetime: int,
) -> None:
    with pytest.raises(ValidationError):
        Settings(
            database_url="postgresql+psycopg://keynest:test@localhost:55432/test",
            jwt_signing_key=signing_key,
            access_token_lifetime_seconds=access_lifetime,
            refresh_token_lifetime_days=refresh_lifetime,
        )
