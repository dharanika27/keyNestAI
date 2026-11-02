"""Legacy record write body-limit tests that need no database.

Uses the same BODY_SIZE_RULES list the application registers, so the tests
cover the production rule set rather than a copy of it.
"""

import logging

import pytest

from app.api.vaults import LEGACY_RECORD_MAX_BODY_BYTES
from app.main import BODY_SIZE_RULES
from app.middleware import RequestBodySizeLimitMiddleware
from tests.asgi_helpers import run_middleware

VAULT = "0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a"
RECORD = "7d2c1f0a-9e8b-4c3d-a1f2-3b4c5d6e7f80"
CREATE_PATH = f"/api/v1/vaults/{VAULT}/records"
ITEM_PATH = f"/api/v1/vaults/{VAULT}/records/{RECORD}"


def _middleware() -> RequestBodySizeLimitMiddleware:
    return RequestBodySizeLimitMiddleware(app=None, rules=BODY_SIZE_RULES)  # type: ignore[arg-type]


def _scope(method: str, path: str) -> dict:
    return {"type": "http", "method": method, "path": path}


def test_legacy_write_routes_are_covered_by_the_production_rules() -> None:
    middleware = _middleware()
    assert middleware._limit_for(_scope("POST", CREATE_PATH)) == LEGACY_RECORD_MAX_BODY_BYTES
    assert middleware._limit_for(_scope("PUT", ITEM_PATH)) == LEGACY_RECORD_MAX_BODY_BYTES
    assert middleware._limit_for(_scope("DELETE", ITEM_PATH)) == LEGACY_RECORD_MAX_BODY_BYTES


def test_read_routes_are_not_body_limited() -> None:
    middleware = _middleware()
    assert middleware._limit_for(_scope("GET", CREATE_PATH)) is None
    assert middleware._limit_for(_scope("GET", ITEM_PATH)) is None


def test_sync_push_rule_still_applies_and_is_separate() -> None:
    middleware = _middleware()
    push = _scope("POST", f"/api/v1/vaults/{VAULT}/sync/push")
    assert middleware._limit_for(push) is not None
    assert middleware._limit_for(push) != LEGACY_RECORD_MAX_BODY_BYTES


@pytest.mark.parametrize(("method", "path"), [("POST", CREATE_PATH), ("PUT", ITEM_PATH), ("DELETE", ITEM_PATH)])
async def test_declared_oversized_legacy_body_is_refused_before_the_app_runs(method: str, path: str) -> None:
    status, inner_called = await run_middleware(
        _middleware(),
        _scope(method, path),
        [b"x" * 10],
        declared_length=str(LEGACY_RECORD_MAX_BODY_BYTES + 1).encode("ascii"),
    )
    assert status == 413
    assert inner_called is False


@pytest.mark.parametrize(("method", "path"), [("POST", CREATE_PATH), ("PUT", ITEM_PATH), ("DELETE", ITEM_PATH)])
async def test_streamed_oversized_legacy_body_is_refused_without_content_length(method: str, path: str) -> None:
    half = LEGACY_RECORD_MAX_BODY_BYTES // 2 + 1
    status, _ = await run_middleware(
        _middleware(),
        _scope(method, path),
        [b"x" * half, b"x" * half],
        declared_length=None,
    )
    assert status == 413


async def test_streamed_legacy_body_within_limit_reaches_the_app() -> None:
    status, inner_called = await run_middleware(
        _middleware(),
        _scope("POST", CREATE_PATH),
        [b"x" * 1024, b"x" * 1024],
        declared_length=None,
    )
    assert status == 200
    assert inner_called is True


async def test_rejected_bodies_are_not_logged_or_echoed(caplog: pytest.LogCaptureFixture) -> None:
    marker = "SYNTHETIC-SECRET-MARKER-" + "Z" * 64
    caplog.set_level(logging.DEBUG)
    status, _ = await run_middleware(
        _middleware(),
        _scope("POST", CREATE_PATH),
        [marker.encode("ascii")],
        declared_length=str(LEGACY_RECORD_MAX_BODY_BYTES + 1).encode("ascii"),
    )
    assert status == 413
    assert marker not in caplog.text
    assert all(marker not in record.getMessage() for record in caplog.records)
