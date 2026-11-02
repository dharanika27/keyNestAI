// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type SyncWirePullChange,
  type SyncWirePullResponse,
  type SyncWirePushRequest,
  type SyncWirePushResponse,
} from '@keynest/shared'
import { IndexedDbVaultRepository } from '../../storage/indexedDbRepository'
import { uniqueDbName, uuidFor } from '../../storage/__tests__/rawIndexedDb'
import { PullTransportError, type PushTransportResult, type SyncTransport } from '../syncTransport'
import { SyncCoordinator, type LockManager } from '../syncCoordinator'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'
const A = uuidFor('rec-a')
const B = uuidFor('rec-b')

type PushStep = PushTransportResult | ((request: SyncWirePushRequest) => PushTransportResult) | Error
type PullStep = SyncWirePullResponse | PullTransportError | Error

interface Harness {
  repo: IndexedDbVaultRepository
  clock: { t: number }
  locks: LockManager & { held: Set<string> }
  pushCalls: SyncWirePushRequest[]
  pullCalls: (string | null)[]
  pushScript: PushStep[]
  pullScript: PullStep[]
  transport: SyncTransport
  coordinator: SyncCoordinator
}

function fakeLocks(): LockManager & { held: Set<string> } {
  const held = new Set<string>()
  return {
    held,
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

function harness(): Harness {
  const repo = new IndexedDbVaultRepository(uniqueDbName('sync-coordinator'))
  const clock = { t: 10_000 }
  const locks = fakeLocks()
  const pushCalls: SyncWirePushRequest[] = []
  const pullCalls: (string | null)[] = []
  const pushScript: PushStep[] = []
  const pullScript: PullStep[] = []

  const transport: SyncTransport = {
    async push(_vault, request) {
      pushCalls.push(request)
      const step = pushScript.shift()
      if (step === undefined) throw new Error('no scripted push')
      if (step instanceof Error) throw step
      return typeof step === 'function' ? step(request) : step
    },
    async pullPage(_vault, cursor) {
      pullCalls.push(cursor)
      const step = pullScript.shift() ?? emptyPage(0, 'cursor-0')
      if (step instanceof Error) throw step
      return step
    },
  }

  const coordinator = new SyncCoordinator({
    repository: repo,
    transport,
    locks,
    now: () => clock.t,
    random: () => 0.5,
  })
  return { repo, clock, locks, pushCalls, pullCalls, pushScript, pullScript, transport, coordinator }
}

function emptyPage(snapshot: number, cursor: string): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes: [], has_more: false, end_of_stream: true }
}

function envelope(recordId: string, version: number): EncryptedRecordEnvelope {
  return { id: recordId, vaultId: VAULT, version, createdAt: 1, updatedAt: 1 + version, ciphertext: new Uint8Array(41).fill(version) }
}

async function seed(repo: IndexedDbVaultRepository, recordId: string, count: number): Promise<void> {
  for (let version = 1; version <= count; version++) {
    await repo.saveRecordIfVersionMatches(envelope(recordId, version), version === 1 ? null : version - 1)
  }
}

/** A success response that applies every operation in the request. */
function applied(request: SyncWirePushRequest): PushTransportResult {
  const body: SyncWirePushResponse = {
    results: request.operations.map((op, index) => ({
      operation_id: op.operation_id,
      status: 'applied',
      record_version: op.record_version,
      change_seq: index + 1,
      format_version: op.kind === 'upsert' ? 1 : null,
      created_at_ms: op.kind === 'upsert' ? op.created_at_ms : null,
      updated_at_ms: op.kind === 'upsert' ? op.updated_at_ms : null,
      deleted_at_ms: null,
      ciphertext_b64: null,
    })),
  }
  return { ok: true, httpStatus: 200, body }
}

function remoteChange(recordId: string, version: number, seq: number, operationId: string): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: operationId,
    record_id: recordId,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: 'upsert',
    format_version: 1,
    created_at_ms: 1,
    updated_at_ms: 1 + version,
    deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(9)),
  }
}

async function outboxStates(repo: IndexedDbVaultRepository): Promise<string[]> {
  return (await repo.listOutboxEntries(VAULT)).map((row) => row.state)
}

describe('SyncCoordinator — acknowledgement and persisted state', () => {
  it('sends pending operations, acknowledges them, and empties the outbox', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push((request) => applied(request))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 0, retryAt: null })
    expect(h.pushCalls[0]?.operations.map((op) => op.operation_id)).toEqual([upsertOperationId(VAULT, A, 1)])
    expect(await h.repo.getOutboxOperations()).toEqual([])
    expect(h.locks.held.size).toBe(0)
  })

  it('stores a 409 rejection as a conflict and holds the record’s later operations', async () => {
    const h = harness()
    await seed(h.repo, A, 2)
    h.pushScript.push(() => ({
      ok: true,
      httpStatus: 409,
      body: { results: [{ operation_id: upsertOperationId(VAULT, A, 1), status: 'conflict', record_version: 3, change_seq: null, format_version: 1, created_at_ms: null, updated_at_ms: null, deleted_at_ms: null, ciphertext_b64: encodeBase64(new Uint8Array(41).fill(7)) }] },
    }))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', rejected: 1 })
    expect(await outboxStates(h.repo)).toEqual(['rejected', 'held'])
    const [conflict] = await h.repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'push', remoteVersion: 3 })
    expect(conflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(7))
  })

  it('recovers an operation left in flight by an ended session, then sends it under the same ID', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    await h.repo.markInFlight(VAULT, [upsertOperationId(VAULT, A, 1)])
    h.pushScript.push((request) => applied(request))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(h.pushCalls[0]?.operations[0]?.operation_id).toBe(upsertOperationId(VAULT, A, 1))
  })
})

describe('SyncCoordinator — transient failures and persisted retry scheduling', () => {
  it('persists a retry time after a network failure and does not resend before it is due', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push({ ok: false, failure: 'network' })

    const first = await h.coordinator.syncVault(VAULT)
    expect(first).toMatchObject({ status: 'stopped', reason: 'network', retryScheduled: 1 })
    const [row] = await h.repo.listOutboxEntries(VAULT)
    expect(row).toMatchObject({ state: 'pending', attemptCount: 1, lastError: 'network' })
    expect(row?.nextAttemptAt).toBe(10_000 + 500)

    // Not due yet: the planner withholds the record and no request is made.
    const early = await h.coordinator.syncVault(VAULT)
    expect(early).toMatchObject({ status: 'completed', retryAt: 10_500 })
    expect(h.pushCalls).toHaveLength(1)

    // Due: the same operation ID is resent and acknowledged.
    h.clock.t = 10_500
    h.pushScript.push((request) => applied(request))
    const retried = await h.coordinator.syncVault(VAULT)
    expect(retried).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(h.pushCalls[1]?.operations[0]?.operation_id).toBe(h.pushCalls[0]?.operations[0]?.operation_id)
  })

  it('treats 429 and 5xx as retryable with backoff, and 401 as a session stop that schedules nothing', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push({ ok: false, failure: 429 })
    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'rate-limited' })
    expect((await h.repo.listOutboxEntries(VAULT))[0]?.nextAttemptAt).not.toBeNull()

    h.clock.t = 20_000
    h.pushScript.push({ ok: false, failure: 503 })
    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'server-error' })

    h.clock.t = 40_000
    h.pushScript.push({ ok: false, failure: 401 })
    const session = await h.coordinator.syncVault(VAULT)
    expect(session).toMatchObject({ status: 'stopped', reason: 'session-required', retryAt: null })
    expect((await h.repo.listOutboxEntries(VAULT))[0]).toMatchObject({ state: 'pending', nextAttemptAt: null })
  })

  it('backs off a pull failure, skips until due, then pulls and clears the schedule', async () => {
    const h = harness()
    h.pullScript.push(new PullTransportError('network'))

    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'network', retryAt: 10_500 })

    expect(await h.coordinator.syncVault(VAULT)).toEqual({ status: 'skipped', reason: 'backing-off' })
    expect(h.pullCalls).toHaveLength(1)

    h.clock.t = 10_500
    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', retryAt: null })
    expect((await h.repo.getSyncCheckpoint(VAULT))?.pullRetryAt).toBeNull()
  })
})

describe('SyncCoordinator — batch failures', () => {
  it('halves the batch after a 413 and sends the smaller batches', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    await seed(h.repo, B, 1)
    await seed(h.repo, uuidFor('rec-c'), 1)
    h.pushScript.push({ ok: false, failure: 413 }, (request) => applied(request), (request) => applied(request), (request) => applied(request))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', acknowledged: 3 })
    expect(h.pushCalls.map((call) => call.operations.length)).toEqual([3, 1, 1, 1])
  })

  it('fails only a single operation that exceeds the body budget, and holds its successor', async () => {
    const h = harness()
    await seed(h.repo, A, 2)
    h.pushScript.push({ ok: false, failure: 413 })

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', failed: 1 })
    expect(await outboxStates(h.repo)).toEqual(['failed', 'held'])
    expect((await h.repo.listOutboxEntries(VAULT))[0]?.reviewReason).toBe('operation-exceeds-body-budget')
  })

  it('stops without applying anything when a response is malformed', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push({ ok: false, failure: 'malformed' })

    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'protocol-violation' })
    expect(await outboxStates(h.repo)).toEqual(['pending'])
  })

  it('releases a batch whose response contradicts the protocol instead of applying it', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push(() => ({
      ok: true,
      httpStatus: 200,
      body: { results: [{ operation_id: 'upsert:unknown:op:1', status: 'applied', record_version: 1, change_seq: 1, format_version: 1, created_at_ms: 1, updated_at_ms: 2, deleted_at_ms: null, ciphertext_b64: null }] },
    }))

    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'protocol-violation' })
    expect(await outboxStates(h.repo)).toEqual(['pending'])
    expect(await h.repo.getOutboxOperations()).toHaveLength(1)
  })

  it('releases the batch when an unexpected error occurs after it was marked in flight', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pushScript.push(new Error('unexpected'))

    await expect(h.coordinator.syncVault(VAULT)).rejects.toThrow('unexpected')

    const [row] = await h.repo.listOutboxEntries(VAULT)
    expect(row).toMatchObject({ state: 'pending', lastError: 'interrupted' })
    expect(row?.nextAttemptAt).not.toBeNull()
  })
})

describe('SyncCoordinator — ownership and concurrency', () => {
  it('skips without any network call when another tab holds the vault lock', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.locks.held.add(`keynest-sync:${VAULT}`)

    expect(await h.coordinator.syncVault(VAULT)).toEqual({ status: 'skipped', reason: 'locked-elsewhere' })
    expect(h.pullCalls).toHaveLength(0)
    expect(h.pushCalls).toHaveLength(0)
  })

  it('lets only one of two concurrent cycles for a vault run', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    let releasePull: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { releasePull = resolve })
    const original = h.transport.pullPage
    h.transport.pullPage = async (vault, cursor, limit) => {
      await gate
      return original.call(h.transport, vault, cursor, limit)
    }
    h.pushScript.push((request) => applied(request))

    const first = h.coordinator.syncVault(VAULT)
    const second = await h.coordinator.syncVault(VAULT)
    releasePull()

    expect(second).toEqual({ status: 'skipped', reason: 'locked-elsewhere' })
    expect(await first).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(h.pushCalls).toHaveLength(1)
  })

  it('keeps a local pending edit when a remote change arrives for the same record, and records a conflict', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pullScript.push({
      snapshot_seq: 1,
      cursor: 'cursor-1',
      changes: [remoteChange(A, 2, 1, `upsert:${VAULT}:${A}:remote-device-2`)],
      has_more: false,
      end_of_stream: true,
    })
    h.pushScript.push((request) => applied(request))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed', pulled: 1, acknowledged: 1 })
    expect((await h.repo.getConflictRecords()).map((conflict) => conflict.source)).toEqual(['pull'])
  })
})

describe('SyncCoordinator — pull', () => {
  it('resets a stale cursor once when the server reports it outside retained history', async () => {
    const h = harness()
    await h.repo.applyPullPage(VAULT, { snapshot_seq: 0, cursor: 'stale-cursor', changes: [], has_more: false, end_of_stream: true }, 1)
    h.pullScript.push(new PullTransportError(410), emptyPage(0, 'fresh'))

    const result = await h.coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'completed' })
    expect(h.pullCalls).toEqual(['stale-cursor', null])
    expect((await h.repo.getSyncCheckpoint(VAULT))?.remoteCursor).toBe('fresh')
  })

  it('stops if the server rejects the restarted stream as well', async () => {
    const h = harness()
    await h.repo.applyPullPage(VAULT, { snapshot_seq: 0, cursor: 'stale-cursor', changes: [], has_more: false, end_of_stream: true }, 1)
    h.pullScript.push(new PullTransportError(410), new PullTransportError(410))

    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'protocol-violation' })
    expect(h.pushCalls).toHaveLength(0)
  })

  it('does not push when a pulled page fails validation', async () => {
    const h = harness()
    await seed(h.repo, A, 1)
    h.pullScript.push({
      snapshot_seq: 2,
      cursor: 'cursor-2',
      changes: [remoteChange(B, 2, 2, 'remote:b:2'), remoteChange(B, 1, 1, 'remote:b:1')],
      has_more: false,
      end_of_stream: true,
    })

    expect(await h.coordinator.syncVault(VAULT)).toMatchObject({ status: 'stopped', reason: 'payload-invalid' })
    expect(h.pushCalls).toHaveLength(0)
    expect(await outboxStates(h.repo)).toEqual(['pending'])
  })
})

describe('createBrowserLockManager', () => {
  it('refuses to create a lock manager when Web Locks are unavailable, so sync cannot run unlocked', async () => {
    // Node 22+ provides navigator.locks, so the absence is simulated explicitly.
    vi.stubGlobal('navigator', {})
    try {
      const { createBrowserLockManager } = await import('../syncCoordinator')
      expect(() => createBrowserLockManager()).toThrow(/Web Locks are unavailable/)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
