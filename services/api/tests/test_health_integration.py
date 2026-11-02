"""Requires a reachable PostgreSQL instance at the configured DATABASE_URL
(see services/api/docker-compose.yml — start it with `docker compose up -d`
before running this file). This is intentionally NOT skipped or mocked if
the database is unreachable: a connection failure here must surface as a
real, visible test failure, not a silent skip or a false pass.
"""

from httpx import AsyncClient


async def test_healthz_reports_ok_against_a_real_database(client: AsyncClient) -> None:
    response = await client.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
