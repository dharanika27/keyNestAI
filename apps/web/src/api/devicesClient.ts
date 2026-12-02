import { ApiError, type AuthClient } from './authClient'

export interface DeviceRecord {
  device_id: string
  label: string | null
  created_at: string
  last_seen_at: string
  revoked_at: string | null
}

function isDeviceRecord(value: unknown): value is DeviceRecord {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  const id = typeof row.device_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.device_id)
  const validDate = (date: unknown) => typeof date === 'string' && Number.isFinite(Date.parse(date))
  return id
    && (row.label === null || typeof row.label === 'string')
    && validDate(row.created_at)
    && validDate(row.last_seen_at)
    && (row.revoked_at === null || validDate(row.revoked_at))
}

export async function listDevices(client: AuthClient): Promise<DeviceRecord[]> {
  const { status, data } = await client.authorizedJsonWithStatus<unknown>('/api/v1/auth/devices', { method: 'GET' })
  if (status !== 200 || !Array.isArray(data) || !data.every(isDeviceRecord)) {
    throw new ApiError('The device list could not be read safely.', status)
  }
  return data
}

export async function revokeDevice(client: AuthClient, deviceId: string): Promise<void> {
  const { status } = await client.authorizedJsonWithStatus<unknown>(
    '/api/v1/auth/devices/' + encodeURIComponent(deviceId) + '/revoke',
    { method: 'POST' },
  )
  if (status !== 204) throw new ApiError('The device could not be revoked.', status)
}