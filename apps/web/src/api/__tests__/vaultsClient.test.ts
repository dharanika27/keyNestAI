import { describe, expect, it, vi } from 'vitest'
import type { VaultMetadataRecord } from '@keynest/shared'
import { AuthClient } from '../authClient'
import { checkVaultRegistered, fetchVaultMetadata, fetchVaultMetadataResult, listVaults, registerVault } from '../vaultsClient'
import { encodeBase64 } from '@keynest/shared'

const VAULT_ID = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function metadata(): VaultMetadataRecord {
  return {
    vaultId: VAULT_ID,
    formatVersion: 1,
    kdfSalt: new Uint8Array(16).fill(1),
    kdfTier: 'desktop_moderate',
    wrappedVaultKey: new Uint8Array(73).fill(2),
    createdAt: 1_700_000_000_000,
  }
}

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function clientWith(handler: (path: string, init: RequestInit | undefined) => Response | Promise<Response>): { client: AuthClient; fetchImpl: ReturnType<typeof vi.fn> } {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as ReturnType<typeof vi.fn>
  const client = new AuthClient({ fetchImpl: fetchImpl as unknown as typeof fetch })
  client.setAccessToken('token')
  return { client, fetchImpl }
}

describe('registerVault', () => {
  it('reports registered on a fresh 201 and sends the wrapped key, never an unwrapped one', async () => {
    const { client, fetchImpl } = clientWith(() => jsonResponse(201, {
      id: VAULT_ID, format_version: 1, kdf_salt_b64: 'AQEBAQEBAQEBAQEBAQEBAQ==',
      kdf_tier: 'desktop_moderate', wrapped_vault_key_b64: 'Ag=='.repeat(1), created_at_ms: 1,
    }))

    const result = await registerVault(client, metadata())

    expect(result).toEqual({ status: 'registered' })
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body).toMatchObject({ id: VAULT_ID, format_version: 1, kdf_tier: 'desktop_moderate' })
    expect(body.wrapped_vault_key_b64).not.toBe('')
    expect(JSON.stringify(body)).not.toContain('master')
    expect(JSON.stringify(body)).not.toContain('password')
  })

  it('reports already-registered on a 409, distinct from a genuine failure', async () => {
    const { client } = clientWith(() => jsonResponse(409, { detail: 'Vault conflict' }))

    expect(await registerVault(client, metadata())).toEqual({ status: 'already-registered' })
  })

  it('reports owned-elsewhere on a 404, distinct from already-registered', async () => {
    const { client } = clientWith(() => jsonResponse(404, { detail: 'Resource not found' }))

    expect(await registerVault(client, metadata())).toEqual({ status: 'owned-elsewhere' })
  })

  it('reports a clear failure on a network error, without throwing', async () => {
    const fetchImpl = (async () => { throw new TypeError('offline') }) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('token')

    const result = await registerVault(client, metadata())

    expect(result.status).toBe('failed')
  })

  it('reports a clear failure on a server error, without throwing', async () => {
    const { client } = clientWith(() => jsonResponse(500, { detail: 'boom' }))

    const result = await registerVault(client, metadata())

    expect(result.status).toBe('failed')
  })

  it('refreshes an expired session once and retries, same as any other authenticated call', async () => {
    let call = 0
    const { client } = clientWith((path) => {
      call += 1
      if (path.endsWith('/refresh')) return jsonResponse(200, { access_token: 'rotated', token_type: 'bearer', expires_in: 900 })
      if (call === 1) return jsonResponse(401, { detail: 'expired' })
      return jsonResponse(201, { id: VAULT_ID, format_version: 1, kdf_salt_b64: 'x', kdf_tier: 'desktop_moderate', wrapped_vault_key_b64: 'x', created_at_ms: 1 })
    })

    expect(await registerVault(client, metadata())).toEqual({ status: 'registered' })
  })
})

describe('listVaults', () => {
  it('returns an empty list only for a confirmed empty account and rejects malformed listings', async () => {
    const empty = clientWith(() => jsonResponse(200, []))
    expect(await listVaults(empty.client)).toEqual([])

    const valid = clientWith(() => jsonResponse(200, [{
      id: VAULT_ID,
      format_version: 1,
      kdf_tier: 'desktop_moderate',
      created_at_ms: 1_700_000_000_000,
    }]))
    expect(await listVaults(valid.client)).toEqual([{
      vaultId: VAULT_ID,
      kdfTier: 'desktop_moderate',
      createdAt: 1_700_000_000_000,
    }])

    const malformed = clientWith(() => jsonResponse(200, [{ id: VAULT_ID, format_version: 2 }]))
    expect(await listVaults(malformed.client)).toBeNull()
  })
})

describe('checkVaultRegistered', () => {
  it('returns true on 200', async () => {
    const { client } = clientWith(() => jsonResponse(200, {
      id: VAULT_ID, format_version: 1, kdf_salt_b64: 'x', kdf_tier: 'desktop_moderate', wrapped_vault_key_b64: 'x', created_at_ms: 1,
    }))
    expect(await checkVaultRegistered(client, VAULT_ID)).toBe(true)
  })

  it('returns false on 404 (confirmed not registered)', async () => {
    const { client } = clientWith(() => jsonResponse(404, { detail: 'Resource not found' }))
    expect(await checkVaultRegistered(client, VAULT_ID)).toBe(false)
  })

  it('returns null (unknown, not "not registered") when the check cannot be completed', async () => {
    const fetchImpl = (async () => { throw new TypeError('offline') }) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('token')
    expect(await checkVaultRegistered(client, VAULT_ID)).toBeNull()
  })

  it('returns null on an unexpected server error rather than claiming unregistered', async () => {
    const { client } = clientWith(() => jsonResponse(500, { detail: 'boom' }))
    expect(await checkVaultRegistered(client, VAULT_ID)).toBeNull()
  })
})


describe('fetchVaultMetadata — server metadata is untrusted input', () => {
  function body(overrides: Record<string, unknown> = {}) {
    return {
      id: VAULT_ID, format_version: 1, kdf_tier: 'desktop_moderate',
      kdf_salt_b64: encodeBase64(new Uint8Array(16).fill(1)),
      wrapped_vault_key_b64: encodeBase64(new Uint8Array(73).fill(2)),
      created_at_ms: 1_700_000_000_000, ...overrides,
    }
  }

  it('returns well-formed metadata unchanged', async () => {
    const { client } = clientWith(() => jsonResponse(200, body()))
    expect(await fetchVaultMetadata(client, VAULT_ID)).toMatchObject({ vaultId: VAULT_ID, formatVersion: 1, kdfTier: 'desktop_moderate' })
  })

  it('rejects (null) a response for a different vault ID, an unknown format, an unknown KDF tier, or wrong-sized key material', async () => {
    const bad: Record<string, unknown>[] = [
      { id: '11111111-1111-4111-8111-111111111111' },
      { format_version: 2 },
      { kdf_tier: 'weak' },
      { kdf_salt_b64: encodeBase64(new Uint8Array(8)) },
      { wrapped_vault_key_b64: encodeBase64(new Uint8Array(72)) },
      { created_at_ms: -1 },
      { kdf_salt_b64: '!!not-base64!!' },
    ]
    for (const override of bad) {
      const { client } = clientWith(() => jsonResponse(200, body(override)))
      expect(await fetchVaultMetadata(client, VAULT_ID)).toBeNull()
    }
  })
})

describe('fetchVaultMetadataResult', () => {
  function validBody() {
    return {
      id: VAULT_ID, format_version: 1, kdf_tier: 'desktop_moderate',
      kdf_salt_b64: encodeBase64(new Uint8Array(16).fill(1)),
      wrapped_vault_key_b64: encodeBase64(new Uint8Array(73).fill(2)),
      created_at_ms: 1_700_000_000_000,
    }
  }

  it('distinguishes a confirmed missing vault from an unavailable server', async () => {
    const missing = clientWith(() => jsonResponse(404, { detail: 'Resource not found' }))
    expect(await fetchVaultMetadataResult(missing.client, VAULT_ID)).toEqual({ status: 'not-found' })

    const unavailable = clientWith(() => jsonResponse(503, { detail: 'busy' }))
    expect(await fetchVaultMetadataResult(unavailable.client, VAULT_ID)).toEqual({ status: 'unavailable' })
  })

  it('refuses malformed metadata without returning key material', async () => {
    const { client } = clientWith(() => jsonResponse(200, validBody()))
    const result = await fetchVaultMetadataResult(client, VAULT_ID)
    expect(result.status).toBe('found')
    if (result.status === 'found') {
      expect(result.metadata.kdfSalt).toHaveLength(16)
      expect(result.metadata.wrappedVaultKey).toHaveLength(73)
    }

    const invalid = clientWith(() => jsonResponse(200, { ...validBody(), format_version: 2 }))
    expect(await fetchVaultMetadataResult(invalid.client, VAULT_ID)).toEqual({ status: 'invalid-metadata' })
  })
})