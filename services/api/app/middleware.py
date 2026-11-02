import json
import re
from dataclasses import dataclass

from starlette.types import ASGIApp, Message, Receive, Scope, Send


@dataclass(frozen=True)
class BodySizeRule:
    method: str
    path_pattern: re.Pattern[str]
    max_bytes: int


class _BodyTooLarge(Exception):
    pass


class RequestBodySizeLimitMiddleware:
    """Rejects request bodies larger than a per-route byte limit with HTTP 413.

    The declared Content-Length is checked first, so oversized requests are
    refused before any body is read. Requests without a Content-Length (for
    example chunked uploads) are counted while streaming and refused as soon
    as the limit is crossed. Request bodies are never logged or echoed.
    """

    def __init__(self, app: ASGIApp, rules: list[BodySizeRule]) -> None:
        self.app = app
        self.rules = rules

    def _limit_for(self, scope: Scope) -> int | None:
        for rule in self.rules:
            if scope["method"] == rule.method and rule.path_pattern.fullmatch(scope["path"]):
                return rule.max_bytes
        return None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = self._limit_for(scope)
        if limit is None:
            await self.app(scope, receive, send)
            return

        declared = _declared_content_length(scope)
        if declared is _INVALID_LENGTH:
            await _send_error(send, 400, "Invalid request")
            return
        if declared is not None and declared > limit:
            await _send_error(send, 413, "Request body too large")
            return

        state = {"received": 0, "overflowed": False, "response_started": False}

        async def limited_receive() -> Message:
            message = await receive()
            if message["type"] == "http.request":
                state["received"] += len(message.get("body", b""))
                if state["received"] > limit:
                    state["overflowed"] = True
                    raise _BodyTooLarge()
            return message

        async def guarded_send(message: Message) -> None:
            if message["type"] == "http.response.start":
                if state["overflowed"]:
                    # FastAPI turns a failed body read into its own 400 response.
                    # Discard it: this middleware sends the 413 instead.
                    return
                state["response_started"] = True
            elif state["overflowed"] and not state["response_started"]:
                return
            await send(message)

        try:
            await self.app(scope, limited_receive, guarded_send)
        except _BodyTooLarge:
            pass
        if state["overflowed"] and not state["response_started"]:
            await _send_error(send, 413, "Request body too large")


_INVALID_LENGTH = object()


def _declared_content_length(scope: Scope) -> int | None | object:
    for name, value in scope.get("headers", []):
        if name == b"content-length":
            text = value.decode("latin-1")
            if not text.isdigit():
                return _INVALID_LENGTH
            return int(text)
    return None


async def _send_error(send: Send, status: int, detail: str) -> None:
    body = json.dumps({"detail": detail}).encode("utf-8")
    await send({
        "type": "http.response.start",
        "status": status,
        "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode("ascii")),
        ],
    })
    await send({"type": "http.response.body", "body": body})
