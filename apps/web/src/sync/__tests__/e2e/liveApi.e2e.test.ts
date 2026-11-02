/// <reference types="node" />
// @vitest-environment node
//
// Real HTTP end-to-end sync test. It runs only when KEYNEST_E2E_BASE_URL is set, so the
// normal offline suite never touches a server. Isolation:
// - It uses one dedicated synthetic account (keynest-e2e-sync@example.com by default, or the
//   address and password in KEYNEST_E2E_EMAIL and KEYNEST_E2E_PASSWORD). It never uses a real
//   user account or credentials.
// - Every test creates its own vault with a fresh UUID, and each device uses its own
//   IndexedDB database name. Nothing is deleted. The API exposes no vault deletion, so the
//   rows remain on the target database, as the existing API integration tests leave theirs.
import { describe, expect, it } from 'vitest'
import {
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type SyncWirePushRequest,
} from '@keynest/shared'
import { ApiError, AuthClient } from '../../../api/authClient'
import { IndexedDbVaultRepository } from '../../../storage/indexedDbRepository'
import { uniqueDbName } from '../../../storage/__tests__/rawIndexedDb'
import { SyncCoordinator, type LockManager } from '../../syncCoordinator'
import { createSyncTransport, type SyncTransport } from '../../syncTransport'

const BASE_URL = process.env.KEYNEST_E2E_BASE_URL

/** Faults injected on the next push request. The request is real; only the response is altered. */
type PushFault = 'drop-response' | 'http-503' | 'fail-before-send'

function liveFetch(faults: PushFault[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input), BASE_URL)
    const fault = url.pathname.endsWith('/sync/push') ? faults.shift() : undefined
    if (fault === 'fail-before-send') {
      // The request never leaves the client.
      throw new TypeError('offline before the request was sent')
    }
    if (fault === 'http-503') {
      return new Response(JSON.stringify({ detail: 'busy' }), { status: 503, headers: { 'content-type': 'application/json' } })
    }
    const response = await fetch(url, init)
    if (fault === 'drop-response') {
      // The server has applied the request; the client never learns the outcome.
      await response.arrayBuffer()
      throw new TypeError('connection reset after the server applied the request')
    }
    return response
  }
}

/** Forwards every call and records the cursors used for pull, to check pagination. */
function recording(transport: SyncTransport, pullCursors: (string | null)[], pushRequests: SyncWirePushRequest[]): SyncTransport {
  return {
    push: async (vault, request) => {
      pushRequests.push(request)
      return transport.push(vault, request)
    },
    pullPage: async (vault, cursor, limit) => {
      pullCursors.push(cursor)
      return transport.pullPage(vault, cursor, limit)
    },
  }
}

function fakeLocks(): LockManager {
  const held = new Set<string>()
  return {
    async request<T>(name: string, _options: { ifAvailable: true }, callback: (lock: object | null) => Promise<T>): Promise<T> {
      if (held.has(name)) return callback(null)
      held.add(name)
      try {
        return await callback({})
      } finally {
        held.delete(name)
      }
    },
  }
}

function envelope(vaultId: string, recordId: string, version: number): EncryptedRecordEnvelope {
  return {
    id: recordId,
    vaultId,
    version,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + version,
    ciphertext: new Uint8Array(41).fill(version),
  }
}

describe.skipIf(!BASE_URL)('sync against a live API (KEYNEST_E2E_BASE_URL)', () => {
  const faults: PushFault[] = []
  const authClient = new AuthClient({ fetchImpl: liveFetch(faults) })
  const clock = { t: Date.now() }

  // One dedicated synthetic account. Registration is rate limited to 5 per hour per IP, so
  // the account is created only if it does not exist, and sign-in happens once per process.
  const email = process.env.KEYNEST_E2E_EMAIL ?? 'keynest-e2e-sync@example.com'
  const password = process.env.KEYNEST_E2E_PASSWORD ?? 'synthetic-e2e-sync-password-123'
  let signedIn: Promise<void> | null = null

  function signIn(): Promise<void> {
    signedIn ??= (async () => {
      try {
        await authClient.login({ email, password })
      } catch (error: unknown) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error
        await authClient.register({ email, password })
        await authClient.login({ email, password })
      }
    })()
    return signedIn
  }

  async function createVault(): Promise<string> {
    const vaultId = crypto.randomUUID()
    const { status } = await authClient.authorizedJsonWithStatus('/api/v1/vaults', {
      method: 'POST',
      body: JSON.stringify({
        id: vaultId,
        format_version: 1,
        kdf_salt_b64: encodeBase64(new Uint8Array(16).fill(3)),
        kdf_tier: 'desktop_moderate',
        wrapped_vault_key_b64: encodeBase64(new Uint8Array(73).fill(4)),
        created_at_ms: clock.t,
      }),
    })
    expect(status).toBe(201)
    return vaultId
  }

  function device(name: string, transport: SyncTransport, pullLimit?: number) {
    const repo = new IndexedDbVaultRepository(uniqueDbName(`e2e-${name}`))
    const coordinator = new SyncCoordinator({
      repository: repo,
      transport,
      locks: fakeLocks(),
      now: () => clock.t,
      random: () => 0.5,
      ...(pullLimit === undefined ? {} : { pullLimit }),
    })
    return { repo, coordinator }
  }

  async function seed(repo: IndexedDbVaultRepository, vaultId: string, recordId: string, version: number): Promise<void> {
    await repo.saveRecordIfVersionMatches(envelope(vaultId, recordId, version), null)
  }

  it('signs in, pushes, acknowledges, and a second device pulls the same ciphertext', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const first = device('push', transport)
    const second = device('pull', transport)

    await seed(first.repo, vault, recordId, 1)
    expect(await first.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 0 })
    expect(await first.repo.getOutboxOperations()).toEqual([])

    expect(await second.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect((await second.repo.getRecord(vault, recordId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('handles a partial 409: a colliding create is rejected while a new record in the same batch is applied', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const colliding = crypto.randomUUID()
    const fresh = crypto.randomUUID()
    const owner = device('owner', transport)
    const late = device('late', transport)

    await seed(owner.repo, vault, colliding, 1)
    expect(await owner.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // The late device created the same record ID independently with different content, so the
    // server's fingerprint differs and it must treat the create as a conflict. It also has a new record.
    await late.repo.saveRecordIfVersionMatches({ ...envelope(vault, colliding, 1), ciphertext: new Uint8Array(41).fill(2) }, null)
    await seed(late.repo, vault, fresh, 1)
    const result = await late.coordinator.syncVault(vault)

    expect(result).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 1 })
    const outbox = await late.repo.getOutboxOperations()
    expect(outbox.map((row) => [row.recordId, row.state])).toEqual([[colliding, 'rejected']])
    const pushConflict = (await late.repo.getConflictRecords()).find((conflict) => conflict.source === 'push')
    expect(pushConflict).toMatchObject({ recordId: colliding, remoteVersion: 1, status: 'unresolved' })
    expect(pushConflict?.localCiphertext).toEqual(new Uint8Array(41).fill(2))
    expect(pushConflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('pages through pulls with advancing cursors until the stream ends', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const writer = device('writer', transport)
    const records = Array.from({ length: 5 }, () => crypto.randomUUID())
    for (const recordId of records) await seed(writer.repo, vault, recordId, 1)
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 5 })

    const cursors: (string | null)[] = []
    const reader = device('reader', recording(transport, cursors, []), 2)
    const result = await reader.coordinator.syncVault(vault)

    expect(result).toMatchObject({ status: 'completed', pulled: 5 })
    // Pages of 2, 2, and 1: three requests, starting from no cursor, with each cursor new.
    expect(cursors).toHaveLength(3)
    expect(cursors[0]).toBeNull()
    expect(new Set(cursors).size).toBe(3)
    expect((await reader.repo.getSyncCheckpoint(vault))?.lastChangeSeq).toBe(5)
    expect(await Promise.all(records.map((id) => reader.repo.getRecord(vault, id)))).toHaveLength(5)
  })

  it('resends after a lost response with the same operation ID, and the server applies it once', async () => {
    await signIn()
    const pushes: SyncWirePushRequest[] = []
    const transport = recording(createSyncTransport(authClient), [], pushes)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('lost', transport)
    const reader = device('lost-reader', createSyncTransport(authClient))

    await seed(writer.repo, vault, recordId, 1)
    faults.push('drop-response')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'network' })
    expect((await writer.repo.getOutboxOperations())[0]).toMatchObject({ state: 'pending', lastError: 'network' })

    // The next cycle pulls before it pushes. The server's echo of our dropped operation is
    // a confirmation (same identity, version, kind, and content), so it is acknowledged
    // without a resend and without a spurious conflict.
    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1, acknowledged: 0 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
    expect(await writer.repo.getConflictRecords()).toEqual([])

    const operationId = upsertOperationId(vault, recordId, 1)
    expect(pushes.map((request) => request.operations.map((op) => op.operation_id))).toEqual([[operationId]])
    expect(await reader.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
  })

  it('resends after a request that never reached the server, and the server applies it', async () => {
    await signIn()
    const pushes: SyncWirePushRequest[] = []
    const transport = recording(createSyncTransport(authClient), [], pushes)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('unsent', transport)

    await seed(writer.repo, vault, recordId, 1)
    faults.push('fail-before-send')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'network' })

    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
    const operationId = upsertOperationId(vault, recordId, 1)
    expect(pushes.map((request) => request.operations.map((op) => op.operation_id))).toEqual([[operationId], [operationId]])
  })

  it('retries a 503 with backoff, then the server applies the batch once', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('busy', transport)

    await seed(writer.repo, vault, recordId, 1)
    faults.push('http-503')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'server-error' })
    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
  })
})
