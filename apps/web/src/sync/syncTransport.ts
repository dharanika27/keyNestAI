import type { SyncWirePullResponse, SyncWirePushRequest, SyncWirePushResponse } from '@keynest/shared'
import { ApiError, type AuthClient } from '../api/authClient'

/**
 * A failure as the coordinator classifies it: an HTTP status, `network` when no
 * response arrived, or `malformed` when a response arrived but does not match the
 * protocol. Bodies are never included, so nothing secret can reach logs or errors.
 */
export type SyncFailure = number | 'network' | 'malformed'

export type PushTransportResult =
  | { ok: true; httpStatus: 200 | 409; body: SyncWirePushResponse }
  | { ok: false; failure: SyncFailure }

export interface SyncTransport {
  push(vaultId: string, request: SyncWirePushRequest): Promise<PushTransportResult>
  pullPage(vaultId: string, cursor: string | null, limit: number): Promise<SyncWirePullResponse>
}

/** A pull request failed. The coordinator decides whether to reset the cursor, back off, or stop. */
export class PullTransportError extends Error {
  readonly failure: SyncFailure

  constructor(failure: SyncFailure) {
    super(`Pull failed: ${String(failure)}`)
    this.name = 'PullTransportError'
    this.failure = failure
  }
}

function failureOf(error: ApiError): SyncFailure {
  return error.kind === 'network' ? 'network' : error.status
}

function isPushResponse(value: unknown): value is SyncWirePushResponse {
  return typeof value === 'object'
    && value !== null
    && Array.isArray((value as { results?: unknown }).results)
}

function isPullResponse(value: unknown): value is SyncWirePullResponse {
  if (typeof value !== 'object' || value === null) return false
  const page = value as Partial<SyncWirePullResponse>
  return Array.isArray(page.changes)
    && typeof page.cursor === 'string'
    && typeof page.snapshot_seq === 'number'
    && typeof page.has_more === 'boolean'
    && typeof page.end_of_stream === 'boolean'
}

/**
 * HTTP adapter for sync v1. It uses the authenticated client, so a 401 refreshes the
 * session once before a failure is reported. Vault IDs are encoded as path segments.
 */
export function createSyncTransport(client: AuthClient): SyncTransport {
  return {
    async push(vaultId, request) {
      try {
        const { status, data } = await client.authorizedJsonWithStatus<SyncWirePushResponse>(
          `/api/v1/vaults/${encodeURIComponent(vaultId)}/sync/push`,
          { method: 'POST', body: JSON.stringify(request) },
          // Push reports per-operation outcomes with 409 when any operation was rejected.
          [409],
        )
        if ((status !== 200 && status !== 409) || !isPushResponse(data)) {
          return { ok: false, failure: status === 200 || status === 409 ? 'malformed' : status }
        }
        return { ok: true, httpStatus: status, body: data }
      } catch (error: unknown) {
        if (error instanceof ApiError) return { ok: false, failure: failureOf(error) }
        throw error
      }
    },

    async pullPage(vaultId, cursor, limit) {
      const query = new URLSearchParams({ limit: String(limit) })
      if (cursor !== null) query.set('cursor', cursor)
      try {
        const { data } = await client.authorizedJsonWithStatus<SyncWirePullResponse>(
          `/api/v1/vaults/${encodeURIComponent(vaultId)}/sync/pull?${query.toString()}`,
          { method: 'GET' },
        )
        if (!isPullResponse(data)) throw new PullTransportError('malformed')
        return data
      } catch (error: unknown) {
        if (error instanceof ApiError) throw new PullTransportError(failureOf(error))
        throw error
      }
    },
  }
}
