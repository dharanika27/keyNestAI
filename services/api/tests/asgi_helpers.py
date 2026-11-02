"""Shared test harness for driving RequestBodySizeLimitMiddleware directly.

Lets unit tests exercise declared and streamed request bodies without a
database or a network socket.
"""

from typing import Any


async def run_middleware(
    middleware: Any,
    scope: dict,
    chunks: list[bytes],
    declared_length: bytes | None,
) -> tuple[int | None, bool]:
    """Returns (status code sent by the middleware, whether the inner app ran)."""
    headers = [(b"content-type", b"application/json")]
    if declared_length is not None:
        headers.append((b"content-length", declared_length))
    scope = {**scope, "headers": headers}
    inner_called = False
    statuses: list[int] = []

    async def inner(_scope, receive, send):
        nonlocal inner_called
        inner_called = True
        while True:
            message = await receive()
            if not message.get("more_body", False):
                break
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"{}"})

    middleware.app = inner
    pending = list(chunks)

    async def receive():
        if pending:
            chunk = pending.pop(0)
            return {"type": "http.request", "body": chunk, "more_body": bool(pending)}
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            statuses.append(message["status"])

    await middleware(scope, receive, send)
    return (statuses[0] if statuses else None, inner_called)
