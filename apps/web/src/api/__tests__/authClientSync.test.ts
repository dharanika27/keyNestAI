import { describe, expect, it, vi } from 'vitest'
import { ApiError, AuthClient } from '../authClient'

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const tokens = { access_token: 'memory-access-token', token_type: 'bearer', expires_in: 900 }
const pushResults = { results: [{ operation_id: 'op-1', status: 'conflict', record_version: 3 }] }

function clientWith(handler: (path: string, call: number) => Response): AuthClient {
  let call = 0
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    call += 1
    return handler(String(input), call)
  }) as unknown as typeof fetch
  return new AuthClient({ fetchImpl })
}

describe('AuthClient — status-specific bodies', () => {
  it('returns a 409 body to a caller that accepts it, so push results are not lost', async () => {
    const client = clientWith(() => jsonResponse(409, pushResults))
    client.setAccessToken('token')

    const { status, data } = await client.authorizedJsonWithStatus<typeof pushResults>('/api/v1/vaults/v/sync/push', {
      method: 'POST', body: '{}',
    }, [409])

    expect(status).toBe(409)
    expect(data).toEqual(pushResults)
  })

  it('still throws on a 409 for a caller that does not accept it, and keeps the body on the error', async () => {
    const client = clientWith(() => jsonResponse(409, { detail: 'Record conflict' }))
    client.setAccessToken('token')

    const error = await client.authorizedJsonWithStatus('/api/v1/x', { method: 'POST', body: '{}' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(409)
    expect((error as ApiError).body).toEqual({ detail: 'Record conflict' })
  })

  it('applies accepted statuses after a 401 refresh-and-retry as well', async () => {
    const client = clientWith((path, call) => {
      if (path.endsWith('/refresh')) return jsonResponse(200, { ...tokens, access_token: 'rotated' })
      return call === 1 ? jsonResponse(401, { detail: 'expired' }) : jsonResponse(409, pushResults)
    })
    client.setAccessToken('expired')

    await expect(client.authorizedJsonWithStatus('/api/v1/vaults/v/sync/push', { method: 'POST', body: '{}' }, [409]))
      .resolves.toEqual({ status: 409, data: pushResults })
    expect(client.getAccessToken()).toBe('rotated')
  })
})

describe('AuthClient — refresh failures', () => {
  it('keeps the session when the refresh endpoint returns 500', async () => {
    const client = clientWith((path) => (path.endsWith('/refresh') ? jsonResponse(500, { detail: 'boom' }) : jsonResponse(200)))
    client.setAccessToken('still-valid')

    await expect(client.refresh()).rejects.toMatchObject({ status: 500 })
    expect(client.getAccessToken()).toBe('still-valid')
  })

  it('keeps the session when the refresh endpoint is rate limited or unavailable', async () => {
    for (const status of [429, 503]) {
      const client = clientWith((path) => (path.endsWith('/refresh') ? jsonResponse(status, { detail: 'busy' }) : jsonResponse(200)))
      client.setAccessToken('still-valid')
      await expect(client.refresh()).rejects.toMatchObject({ status })
      expect(client.getAccessToken()).toBe('still-valid')
    }
  })

  it('keeps the session on a network failure', async () => {
    const fetchImpl = (async () => { throw new TypeError('offline') }) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('still-valid')

    await expect(client.refresh()).rejects.toMatchObject({ kind: 'network' })
    expect(client.getAccessToken()).toBe('still-valid')
  })

  it('clears the session when the refresh credential is rejected with 401', async () => {
    const client = clientWith((path) => (path.endsWith('/refresh') ? jsonResponse(401, { detail: 'revoked' }) : jsonResponse(200)))
    client.setAccessToken('stale')

    await expect(client.refresh()).rejects.toMatchObject({ status: 401 })
    expect(client.getAccessToken()).toBeNull()
  })
})
