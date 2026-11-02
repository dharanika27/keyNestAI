"""Sync input-size and request-size hardening tests that need no database.

Covers pre-decode encoded-size rejection, decoded ciphertext bounds, the
sync batch operation cap, and the request body size middleware.
"""

import base64
import uuid

import pytest
from pydantic import ValidationError

from app.api import vaults as vaults_module
from app.api.vaults import (
    ENCODED_CIPHERTEXT_MAX_LENGTH,
    MAX_CIPHERTEXT_BYTES,
    RecordCreateRequest,
    SyncPushRequest,
    SyncUpsertOperation,
    validate_base64,
)
from app.middleware import BodySizeRule, RequestBodySizeLimitMiddleware
from tests.asgi_helpers import run_middleware as _run
import re


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def upsert_operation(ciphertext_b64: str, operation_id: str = "op-1") -> dict:
    return {
        "operation_id": operation_id,
        "kind": "upsert",
        "record_id": str(uuid.uuid4()),
        "base_version": None,
        "record_version": 1,
        "format_version": 1,
        "created_at_ms": 1700000000100,
        "updated_at_ms": 1700000000101,
        "ciphertext_b64": ciphertext_b64,
    }


def test_encoded_ciphertext_over_limit_is_rejected_before_decoding(monkeypatch: pytest.MonkeyPatch) -> None:
    def decode_must_not_run(*_args: object, **_kwargs: object) -> bytes:
        raise AssertionError("base64 decoding ran on an oversized encoded input")

    monkeypatch.setattr(vaults_module.base64, "b64decode", decode_must_not_run)
    oversized = "A" * (ENCODED_CIPHERTEXT_MAX_LENGTH + 4)
    with pytest.raises(ValueError, match="Invalid Base64 length"):
        validate_base64(oversized, 41, MAX_CIPHERTEXT_BYTES)


def test_maximum_decoded_ciphertext_is_accepted() -> None:
    maximum = bytes(MAX_CIPHERTEXT_BYTES)
    encoded = b64(maximum)
    assert len(encoded) == ENCODED_CIPHERTEXT_MAX_LENGTH
    assert len(validate_base64(encoded, 41, MAX_CIPHERTEXT_BYTES)) == MAX_CIPHERTEXT_BYTES


def test_decoded_ciphertext_one_byte_over_limit_is_rejected() -> None:
    # Same encoded length as the maximum (ceil rounding), so only the decoded
    # bound can reject it.
    over = bytes(MAX_CIPHERTEXT_BYTES + 1)
    encoded = b64(over)
    assert len(encoded) == ENCODED_CIPHERTEXT_MAX_LENGTH
    with pytest.raises(ValueError, match="Invalid byte length"):
        validate_base64(encoded, 41, MAX_CIPHERTEXT_BYTES)


def test_legacy_record_create_rejects_oversized_encoded_ciphertext() -> None:
    with pytest.raises(ValidationError):
        RecordCreateRequest(
            id=uuid.uuid4(),
            created_at_ms=1700000000100,
            updated_at_ms=1700000000100,
            ciphertext_b64="A" * (ENCODED_CIPHERTEXT_MAX_LENGTH + 4),
        )


def test_sync_upsert_rejects_decoded_ciphertext_over_limit() -> None:
    with pytest.raises(ValidationError):
        SyncUpsertOperation(**upsert_operation(b64(bytes(MAX_CIPHERTEXT_BYTES + 1))))


def test_sync_upsert_rejects_encoded_ciphertext_over_limit_without_echoing_it() -> None:
    oversized = "A" * (ENCODED_CIPHERTEXT_MAX_LENGTH + 4)
    with pytest.raises(ValidationError) as excinfo:
        SyncUpsertOperation(**upsert_operation(oversized))
    assert oversized not in str(excinfo.value)


def test_sync_push_rejects_more_than_one_hundred_operations() -> None:
    operations = [upsert_operation(b64(bytes([1]) * 41), operation_id=f"op-{index}") for index in range(101)]
    with pytest.raises(ValidationError):
        SyncPushRequest(operations=operations)


def test_sync_push_accepts_exactly_one_hundred_operations() -> None:
    operations = [upsert_operation(b64(bytes([1]) * 41), operation_id=f"op-{index}") for index in range(100)]
    assert len(SyncPushRequest(operations=operations).operations) == 100


PUSH_PATH = "/api/v1/vaults/0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a/sync/push"


def _middleware(limit: int) -> RequestBodySizeLimitMiddleware:
    rule = BodySizeRule(method="POST", path_pattern=re.compile(r"/api/v1/vaults/[^/]+/sync/push"), max_bytes=limit)
    return RequestBodySizeLimitMiddleware(app=None, rules=[rule])  # type: ignore[arg-type]


async def test_middleware_rejects_declared_oversized_body_without_calling_the_app() -> None:
    middleware = _middleware(limit=100)
    scope = {"type": "http", "method": "POST", "path": PUSH_PATH}
    status, inner_called = await _run(middleware, scope, [b"x" * 10], declared_length=b"101")
    assert status == 413
    assert inner_called is False


async def test_middleware_enforces_limit_while_streaming_when_length_is_undeclared() -> None:
    middleware = _middleware(limit=100)
    scope = {"type": "http", "method": "POST", "path": PUSH_PATH}
    status, _ = await _run(middleware, scope, [b"x" * 60, b"x" * 60], declared_length=None)
    assert status == 413


async def test_middleware_passes_bodies_within_limit() -> None:
    middleware = _middleware(limit=100)
    scope = {"type": "http", "method": "POST", "path": PUSH_PATH}
    status, inner_called = await _run(middleware, scope, [b"x" * 40, b"x" * 40], declared_length=b"80")
    assert status == 200
    assert inner_called is True


async def test_middleware_rejects_non_numeric_content_length() -> None:
    middleware = _middleware(limit=100)
    scope = {"type": "http", "method": "POST", "path": PUSH_PATH}
    status, inner_called = await _run(middleware, scope, [b"x"], declared_length=b"-1")
    assert status == 400
    assert inner_called is False


async def test_middleware_does_not_limit_other_routes() -> None:
    middleware = _middleware(limit=10)
    scope = {"type": "http", "method": "POST", "path": "/api/v1/vaults/0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a/sync/pull"}
    status, inner_called = await _run(middleware, scope, [b"x" * 500], declared_length=b"500")
    assert status == 200
    assert inner_called is True
