import { describe, expect, it, vi } from 'vitest'
import { ApiError, AuthClient } from '../authClient'

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const tokens = { access_token: 'memory-access-token', token_type: 'bearer', expires_in: 900 }
const user = { id: '00000000-0000-0000-0000-000000000001', email: 'synthetic@example.test' }

describe('AuthClient', () => {
  it('supports register, login, current-user lookup, refresh, and logout', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const path = String(input)
      if (path.endsWith('/register')) return jsonResponse(201, user)
      if (path.endsWith('/login')) return jsonResponse(200, tokens)
      if (path.endsWith('/me')) return jsonResponse(200, user)
      if (path.endsWith('/refresh')) return jsonResponse(200, { ...tokens, access_token: 'rotated-access-token' })
      if (path.endsWith('/logout')) return jsonResponse(204)
      throw new Error(`Unexpected path: ${path}`)
    }) as unknown as typeof fetch

    const client = new AuthClient({ fetchImpl })
    await expect(client.register({ email: user.email, password: 'synthetic-password-long' })).resolves.toEqual(user)
    await expect(client.login({ email: user.email, password: 'synthetic-password-long' })).resolves.toEqual(tokens)
    await expect(client.currentUser()).resolves.toEqual(user)
    await expect(client.refresh()).resolves.toEqual({ ...tokens, access_token: 'rotated-access-token' })
    await client.logout()

    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/v1/auth/logout',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(client.getAccessToken()).toBeNull()
    expect(window.localStorage.getItem('access_token')).toBeNull()
    expect(window.localStorage.getItem('keynest_refresh')).toBeNull()
  })

  it('sends the same stable device_id on login, refresh, and logout (Milestone 6.1)', async () => {
    const bodiesSent: Record<string, unknown>[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input)
      if (typeof init?.body === 'string') bodiesSent.push(JSON.parse(init.body) as Record<string, unknown>)
      if (path.endsWith('/login')) return jsonResponse(200, tokens)
      if (path.endsWith('/refresh')) return jsonResponse(200, tokens)
      if (path.endsWith('/logout')) return jsonResponse(204)
      throw new Error(`Unexpected path: ${path}`)
    }) as unknown as typeof fetch

    const client = new AuthClient({ fetchImpl })
    await client.login({ email: user.email, password: 'synthetic-password-long' })
    await client.refresh()
    await client.logout()

    expect(bodiesSent).toHaveLength(3)
    const deviceIds = bodiesSent.map((body) => body.device_id)
    expect(deviceIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
    expect(new Set(deviceIds).size).toBe(1)
    // The master password and account password never travel alongside device_id, or at all
    // beyond the one login call that needs the account password.
    expect(bodiesSent[0]).not.toHaveProperty('vault_key')
    expect(bodiesSent[1]).not.toHaveProperty('password')
    expect(bodiesSent[2]).not.toHaveProperty('password')
  })

  it('clears authentication state and pauses remote sync after refresh failure', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { detail: 'Invalid refresh token' })) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('expired-token')
    const pausedStates: boolean[] = []
    client.onRemoteStatusChange((paused) => pausedStates.push(paused))

    await expect(client.refresh()).rejects.toMatchObject({ status: 401, kind: 'authentication' })
    expect(client.getAccessToken()).toBeNull()
    expect(pausedStates.at(-1)).toBe(true)
  })

  it('serializes concurrent refresh requests into one network call', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let refreshCalls = 0
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/refresh')) {
        refreshCalls += 1
        await gate
        return jsonResponse(200, { ...tokens, access_token: 'single-refresh-result' })
      }
      throw new Error(`Unexpected path: ${String(input)}`)
    }) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })

    const first = client.refresh()
    const second = client.refresh()
    release?.()
    const [a, b] = await Promise.all([first, second])

    expect(a).toEqual(b)
    expect(refreshCalls).toBe(1)
    expect(client.getAccessToken()).toBe('single-refresh-result')
  })

  it('does not loop after an authentication 401 retry', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { detail: 'Unauthorized' })) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('expired-token')

    await expect(client.currentUser()).rejects.toBeInstanceOf(ApiError)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('pauses remote sync on network failure without clearing local data', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('Offline') }) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('existing-memory-token')

    await expect(client.currentUser()).rejects.toMatchObject({ status: 0, kind: 'network' })
    expect(client.getAccessToken()).toBe('existing-memory-token')
  })
})
