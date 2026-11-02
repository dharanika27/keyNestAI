from collections.abc import AsyncGenerator
from itertools import count

import pytest
from httpx import ASGITransport, AsyncClient

from app.main import app

_client_ips = count(1)


@pytest.fixture
async def client() -> AsyncGenerator[AsyncClient, None]:
    """An HTTP client bound directly to the FastAPI app via ASGI transport
    — no real network socket, but any route that touches the database
    still makes a real call to whatever DATABASE_URL is configured."""
    transport = ASGITransport(
        app=app,
        client=(f"198.51.100.{next(_client_ips)}", 12345),
    )
    async with AsyncClient(transport=transport, base_url="https://test") as ac:
        yield ac
