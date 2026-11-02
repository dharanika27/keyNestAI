import { describe, expect, it, vi } from 'vitest'
import { AuthClient } from '../../api/authClient'
import { createSyncTransport, PullTransportError } from '../syncTransport'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'
const request = { operations: [] }

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function transportWith(handler: (path: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch
  const client = new AuthClient({ fetchImpl })
  client.setAccessToken('token')
  return { transport: createSyncTransport(client), fetchImpl }
}

describe('createSyncTransport — push', () => {
  it('reads per-operation results from a 409 and reports the status', async () => {
    const body = { results: [{ operation_id: 'op', status: 'conflict', record_version: 2 }] }
    const { transport } = transportWith(() => jsonResponse(409, body))

    await expect(transport.push(VAULT, request)).resolves.toEqual({ ok: true, httpStatus: 409, body })
  })

  it('reports a 200 result set as success', async () => {
    const body = { results: [] }
    const { transport } = transportWith(() => jsonResponse(200, body))

    await expect(transport.push(VAULT, request)).resolves.toEqual({ ok: true, httpStatus: 200, body })
  })

  it('reports a 200 response that does not match the protocol as malformed', async () => {
    const { transport } = transportWith(() => jsonResponse(200, { unexpected: true }))

    await expect(transport.push(VAULT, request)).resolves.toEqual({ ok: false, failure: 'malformed' })
  })

  it('reports HTTP failures by status and transport failures as network', async () => {
    const statused = transportWith(() => jsonResponse(429, { detail: 'slow down' }))
    await expect(statused.transport.push(VAULT, request)).resolves.toEqual({ ok: false, failure: 429 })

    const offline = transportWith(() => { throw new TypeError('offline') })
    await expect(offline.transport.push(VAULT, request)).resolves.toEqual({ ok: false, failure: 'network' })
  })

  it('posts to the vault path with the bearer token and no secret in the URL', async () => {
    const { transport, fetchImpl } = transportWith(() => jsonResponse(200, { results: [] }))

    await transport.push(VAULT, request)

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`/api/v1/vaults/${VAULT}/sync/push`)
    expect(String(init.method)).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer token')
  })
})

describe('createSyncTransport — pull', () => {
  it('sends the cursor and limit and returns a valid page', async () => {
    const page = { snapshot_seq: 0, cursor: 'next', changes: [], has_more: false, end_of_stream: true }
    const { transport, fetchImpl } = transportWith(() => jsonResponse(200, page))

    await expect(transport.pullPage(VAULT, 'current.cursor', 50)).resolves.toEqual(page)
    const [url] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
    expect(url).toBe(`/api/v1/vaults/${VAULT}/sync/pull?limit=50&cursor=current.cursor`)
  })

  it('maps a 410 to a pull failure the coordinator can act on', async () => {
    const { transport } = transportWith(() => jsonResponse(410, { detail: 'outside retained history' }))

    const error = await transport.pullPage(VAULT, 'old', 50).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PullTransportError)
    expect((error as PullTransportError).failure).toBe(410)
  })

  it('rejects a page that does not match the protocol', async () => {
    const { transport } = transportWith(() => jsonResponse(200, { changes: 'not-a-list' }))

    const error = await transport.pullPage(VAULT, null, 50).catch((e: unknown) => e)
    expect((error as PullTransportError).failure).toBe('malformed')
  })
})
