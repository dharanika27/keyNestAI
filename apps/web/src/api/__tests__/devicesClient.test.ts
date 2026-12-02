import { describe, expect, it, vi } from 'vitest'
import { ApiError, AuthClient } from '../authClient'
import { listDevices, revokeDevice } from '../devicesClient'

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const device = {
  device_id: '11111111-1111-4111-8111-111111111111',
  label: null,
  created_at: '2026-01-01T00:00:00Z',
  last_seen_at: '2026-01-02T00:00:00Z',
  revoked_at: null,
}

describe('device management API client', () => {
  it('lists only validated device records', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, [device])) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('memory-token')

    await expect(listDevices(client)).resolves.toEqual([device])
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/v1/auth/devices',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('refuses malformed device response data', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, [{ ...device, device_id: 'not-a-device-id' }])) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('memory-token')

    await expect(listDevices(client)).rejects.toBeInstanceOf(ApiError)
  })

  it('posts revocation for the selected device and expects the contract 204 response', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(204)) as unknown as typeof fetch
    const client = new AuthClient({ fetchImpl })
    client.setAccessToken('memory-token')

    await expect(revokeDevice(client, device.device_id)).resolves.toBeUndefined()
    expect(fetchImpl).toHaveBeenCalledWith(
      '/api/v1/auth/devices/' + device.device_id + '/revoke',
      expect.objectContaining({ method: 'POST' }),
    )
  })
})