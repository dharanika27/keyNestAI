import base64
import uuid

import pytest
from httpx import AsyncClient

REGISTER_URL = "/api/v1/auth/register"
LOGIN_URL = "/api/v1/auth/login"
VAULTS_URL = "/api/v1/vaults"


def credential() -> tuple[str, str]:
    return f"{uuid.uuid4()}@example.com", "synthetic-account-password-123"


async def login(client: AsyncClient) -> tuple[str, str, str]:
    email, password = credential()
    registered = await client.post(REGISTER_URL, json={"email": email, "password": password})
    assert registered.status_code == 201
    logged_in = await client.post(LOGIN_URL, json={"email": email, "password": password})
    assert logged_in.status_code == 200
    return logged_in.json()["access_token"], email, password


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


async def create_vault(
    client: AsyncClient,
    token: str,
    vault_id: uuid.UUID,
    created_at_ms: int,
) -> None:
    response = await client.post(
        VAULTS_URL,
        headers=auth(token),
        json={
            "id": str(vault_id),
            "format_version": 1,
            "kdf_salt_b64": b64(bytes(16)),
            "kdf_tier": "desktop_moderate",
            "wrapped_vault_key_b64": b64(bytes(73)),
            "created_at_ms": created_at_ms,
        },
    )
    assert response.status_code == 201


@pytest.mark.asyncio
async def test_authenticated_owner_vault_discovery(client: AsyncClient) -> None:
    unauthenticated = await client.get(VAULTS_URL)
    assert unauthenticated.status_code == 401

    token_a, _, _ = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token_a, vault_id, 1700000000000)

    response = await client.get(VAULTS_URL, headers=auth(token_a))

    assert response.status_code == 200
    assert response.json() == [
        {
            "id": str(vault_id),
            "format_version": 1,
            "kdf_tier": "desktop_moderate",
            "created_at_ms": 1700000000000,
        }
    ]
    forbidden_fields = {
        "kdf_salt_b64",
        "wrapped_vault_key_b64",
        "derived_key",
        "vault_key",
        "password",
        "plaintext",
        "ciphertext_b64",
        "ciphertext",
        "records",
        "owner_user_id",
    }
    assert forbidden_fields.isdisjoint(response.json()[0])


@pytest.mark.asyncio
async def test_authenticated_empty_account_discovery(client: AsyncClient) -> None:
    token, _, _ = await login(client)

    response = await client.get(VAULTS_URL, headers=auth(token))

    assert response.status_code == 200
    assert response.json() == []


@pytest.mark.asyncio
async def test_vault_discovery_isolated_between_two_users(client: AsyncClient) -> None:
    token_a, _, _ = await login(client)
    token_b, _, _ = await login(client)
    vault_a = uuid.uuid4()
    vault_b = uuid.uuid4()
    await create_vault(client, token_a, vault_a, 1700000000100)
    await create_vault(client, token_b, vault_b, 1700000000200)

    response_a = await client.get(VAULTS_URL, headers=auth(token_a))
    response_b = await client.get(VAULTS_URL, headers=auth(token_b))

    assert response_a.status_code == 200
    assert response_b.status_code == 200
    assert [item["id"] for item in response_a.json()] == [str(vault_a)]
    assert [item["id"] for item in response_b.json()] == [str(vault_b)]
    assert str(vault_b) not in response_a.text
    assert str(vault_a) not in response_b.text


def _vault_body(vault_id: uuid.UUID) -> dict[str, object]:
    return {
        "id": str(vault_id),
        "format_version": 1,
        "kdf_salt_b64": b64(bytes(16)),
        "kdf_tier": "desktop_moderate",
        "wrapped_vault_key_b64": b64(bytes(73)),
        "created_at_ms": 1_700_000_000_000,
    }


@pytest.mark.asyncio
async def test_registering_an_existing_vault_returns_409_for_owner_and_404_for_others(client: AsyncClient) -> None:
    # Regression: both branches used to read the expired ORM user after rollback and
    # fail with a 500 (MissingGreenlet) instead of the documented 409 / 404.
    token_a, _, _ = await login(client)
    token_b, _, _ = await login(client)
    vault_id = uuid.uuid4()
    await create_vault(client, token_a, vault_id, 1_700_000_000_000)

    again = await client.post(VAULTS_URL, headers=auth(token_a), json=_vault_body(vault_id))
    assert again.status_code == 409
    assert again.json() == {"detail": "Vault conflict"}

    foreign = await client.post(VAULTS_URL, headers=auth(token_b), json=_vault_body(vault_id))
    assert foreign.status_code == 404
    assert foreign.json() == {"detail": "Resource not found"}

    # The foreign attempt changed nothing: owner still has exactly this vault, B has none.
    assert [v["id"] for v in (await client.get(VAULTS_URL, headers=auth(token_a))).json()] == [str(vault_id)]
    assert (await client.get(VAULTS_URL, headers=auth(token_b))).json() == []
