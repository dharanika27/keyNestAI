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
  name: string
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

function harness(overrides: { dbName?: string; maxPullPages?: number } = {}): Harness {
  const name = overrides.dbName ?? uniqueDbName('sync-coordinator')
  const repo = new IndexedDbVaultRepository(name)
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
    maxPullPages: overrides.maxPullPages,
  })
  return { name, repo, clock, locks, pushCalls, pullCalls, pushScript, pullScript, transport, coordinator }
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

function remoteDelete(recordId: string, version: number, seq: number, operationId: string, deletedAtMs: number): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: operationId,
    record_id: recordId,
    version,
    base_version: version - 1,
    kind: 'delete',
    format_version: null,
    created_at_ms: null,
    updated_at_ms: null,
    deleted_at_ms: deletedAtMs,
    ciphertext_b64: null,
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

describe('SyncCoordinator — initial sync into an empty device (Milestone 6.4)', () => {
  it('pulls a multi-page remote history from scratch (cursor=null), applies a tombstone introduced mid-stream, and assigns native lineage to everything pulled', async () => {
    // maxPullPages: 1 forces exactly one page per syncVault() call, so this exercises the
    // same multi-call loop a real "Sync now" action drives, without needing hundreds of
    // real pages to prove the mechanism.
    const h = harness({ maxPullPages: 1 })
    const recA = uuidFor('init-a')
    const recB = uuidFor('init-b')
    const recC = uuidFor('init-c')
    const recD = uuidFor('init-d')
    const recDeleted = uuidFor('init-deleted')

    h.pullScript.push(
      {
        snapshot_seq: 2, cursor: 'c1', has_more: true, end_of_stream: false,
        changes: [remoteChange(recA, 1, 1, 'remote:init-a:1'), remoteChange(recDeleted, 1, 2, 'remote:init-deleted:1')],
      },
      {
        snapshot_seq: 4, cursor: 'c2', has_more: true, end_of_stream: false,
        changes: [remoteChange(recB, 1, 3, 'remote:init-b:1'), remoteDelete(recDeleted, 2, 4, 'remote:init-deleted:2', 500)],
      },
      {
        snapshot_seq: 6, cursor: 'c3', has_more: false, end_of_stream: true,
        changes: [remoteChange(recC, 1, 5, 'remote:init-c:1'), remoteChange(recD, 1, 6, 'remote:init-d:1')],
      },
    )

    const results = []
    for (let i = 0; i < 10 && (results.length === 0 || results.at(-1)?.status !== 'completed'); i++) {
      results.push(await h.coordinator.syncVault(VAULT))
    }

    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({ status: 'stopped', reason: 'pull-incomplete' })
    expect(results[1]).toMatchObject({ status: 'stopped', reason: 'pull-incomplete' })
    expect(results[2]).toMatchObject({ status: 'completed', pulled: 2 })

    for (const id of [recA, recB, recC, recD]) {
      const record = await h.repo.getRecord(VAULT, id)
      expect(record?.version).toBe(1)
      expect((await h.repo.getLineage(VAULT, id))?.state).toBe('native')
    }

    expect(await h.repo.getRecord(VAULT, recDeleted)).toBeNull()
    const tombstone = (await h.repo.getTombstones(VAULT)).find((row) => row.recordId === recDeleted)
    expect(tombstone?.recordVersion).toBe(2)
    expect((await h.repo.getLineage(VAULT, recDeleted))?.state).toBe('native')

    const checkpoint = await h.repo.getSyncCheckpoint(VAULT)
    expect(checkpoint?.lastSuccessfulSyncAt).not.toBeNull()
    expect(checkpoint?.remoteCursor).toBe('c3')
  })

  it('an interrupted initial sync resumes safely from a fresh repository and coordinator, with no duplicate or missed changes', async () => {
    const h = harness({ maxPullPages: 1 })
    const recA = uuidFor('resume-a')
    const recB = uuidFor('resume-b')
    const recC = uuidFor('resume-c')

    h.pullScript.push(
      { snapshot_seq: 1, cursor: 'rc1', has_more: true, end_of_stream: false, changes: [remoteChange(recA, 1, 1, 'remote:resume-a:1')] },
      { snapshot_seq: 2, cursor: 'rc2', has_more: true, end_of_stream: false, changes: [remoteChange(recB, 1, 2, 'remote:resume-b:1')] },
      { snapshot_seq: 3, cursor: 'rc3', has_more: false, end_of_stream: true, changes: [remoteChange(recC, 1, 3, 'remote:resume-c:1')] },
    )

    const first = await h.coordinator.syncVault(VAULT)
    expect(first).toMatchObject({ status: 'stopped', reason: 'pull-incomplete' })
    expect(await h.repo.getRecord(VAULT, recA)).not.toBeNull()
    expect(await h.repo.getRecord(VAULT, recB)).toBeNull()

    // "App restart": a brand-new repository instance and a brand-new coordinator, reading
    // only what is actually persisted in the same underlying storage — nothing carried over
    // in application memory.
    const resumedRepo = new IndexedDbVaultRepository(h.name)
    const resumedCoordinator = new SyncCoordinator({
      repository: resumedRepo,
      transport: h.transport,
      locks: fakeLocks(),
      now: () => h.clock.t,
      random: () => 0.5,
      maxPullPages: 1,
    })

    const second = await resumedCoordinator.syncVault(VAULT)
    expect(second).toMatchObject({ status: 'stopped', reason: 'pull-incomplete' })
    const third = await resumedCoordinator.syncVault(VAULT)
    expect(third).toMatchObject({ status: 'completed', pulled: 1 })

    for (const id of [recA, recB, recC]) {
      expect(await resumedRepo.getRecord(VAULT, id)).not.toBeNull()
      expect((await resumedRepo.getLineage(VAULT, id))?.state).toBe('native')
    }
    // Exactly the three expected cursor values, in order: the resumed coordinator picked up
    // from the persisted checkpoint rather than restarting from null and reprocessing page one.
    expect(h.pullCalls).toEqual([null, 'rc1', 'rc2'])
  })
})

// Milestone 6.5, scenarios 3 and 4: deterministic two-device concurrent-edit coverage.
// These use two independent harness() instances (independent repository, independent
// coordinator, independent scripted transport each) and manually script each device's push
// response to be exactly what the real server's compare-and-swap semantics would produce
// (verified against services/api/app/api/vaults.py's actual push handler earlier in this
// session) — not a live two-device integration test. Real two-device integration coverage
// for these same scenarios needs the dedicated Docker Postgres and a live API instance,
// which were unavailable while this milestone was implemented; see
// apps/web/src/sync/__tests__/e2e/liveApi.e2e.test.ts for the live-backend harness these
// scenarios should also be run against once that environment is reachable.
describe('SyncCoordinator — concurrent two-device edits and deletes (Milestone 6.5, deterministic)', () => {
  it('scenario 3: both devices edit the same record concurrently — the loser gets a resolvable conflict, never a silent overwrite', async () => {
    const recordId = crypto.randomUUID()
    const deviceA = harness()
    const deviceB = harness()
    // A common synced baseline on both devices: version 1, already acknowledged (no
    // outstanding outbox row), exactly as if both had pulled it earlier.
    const baseline: EncryptedRecordEnvelope = { id: recordId, vaultId: VAULT, version: 1, createdAt: 1, updatedAt: 2, ciphertext: new Uint8Array(41).fill(1) }
    await deviceA.repo.saveRecord(baseline)
    await deviceB.repo.saveRecord(baseline)

    // Each device edits independently, unaware of the other.
    const editByA: EncryptedRecordEnvelope = { ...baseline, version: 2, updatedAt: 10, ciphertext: new Uint8Array(41).fill(100) }
    const editByB: EncryptedRecordEnvelope = { ...baseline, version: 2, updatedAt: 20, ciphertext: new Uint8Array(41).fill(200) }
    await deviceA.repo.saveRecordIfVersionMatches(editByA, 1)
    await deviceB.repo.saveRecordIfVersionMatches(editByB, 1)

    // Device A pushes first; the server accepts it, being first to arrive.
    deviceA.pushScript.push((request) => ({
      ok: true, httpStatus: 200,
      body: { results: request.operations.map((op) => {
        if (op.kind !== 'upsert') throw new Error('expected an upsert operation')
        return { operation_id: op.operation_id, status: 'applied', record_version: 2, change_seq: 1, format_version: 1, created_at_ms: op.created_at_ms, updated_at_ms: op.updated_at_ms, deleted_at_ms: null, ciphertext_b64: op.ciphertext_b64 }
      }) },
    }))
    expect(await deviceA.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // Device B's push, based on the same now-stale base_version=1, is correctly rejected —
    // the server echoes its actual canonical state (device A's content), never silently
    // overwritten by whichever push happens to land first or last.
    deviceB.pushScript.push((request) => ({
      ok: true, httpStatus: 409,
      body: { results: request.operations.map((op) => ({ operation_id: op.operation_id, status: 'conflict', record_version: 2, change_seq: null, format_version: 1, created_at_ms: editByA.createdAt, updated_at_ms: editByA.updatedAt, deleted_at_ms: null, ciphertext_b64: encodeBase64(editByA.ciphertext) })) },
    }))
    expect(await deviceB.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', rejected: 1 })

    // Device B's own edit is still right there locally — nothing was lost — alongside a
    // conflict record describing exactly what the server actually holds.
    expect((await deviceB.repo.getRecord(VAULT, recordId))?.ciphertext).toEqual(editByB.ciphertext)
    const [conflict] = await deviceB.repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'push', localVersion: 2, remoteVersion: 2 })
    expect(conflict?.localCiphertext).toEqual(editByB.ciphertext)
    expect(conflict?.remoteCiphertext).toEqual(editByA.ciphertext)
    expect((await deviceB.repo.getLineage(VAULT, recordId))?.state).toBe('native')

    // Device B resolves by keeping the remote (device A's) version — the Milestone 6.5 fix
    // under test: this conflict's lineage is 'native', not 'publishBlocked', and must still
    // be resolvable.
    const resolved = await deviceB.repo.resolveConflict(VAULT, conflict?.conflictId ?? '', 'keep-remote', 100)
    expect(resolved).toEqual({ status: 'resolved', recordId })
    expect((await deviceB.repo.getRecord(VAULT, recordId))?.ciphertext).toEqual(editByA.ciphertext)
    expect((await deviceB.repo.getLineage(VAULT, recordId))?.state).toBe('remoteKnown')
  })

  it('scenario 4a: both devices delete the same record concurrently — one succeeds, the other gets a resolvable conflict', async () => {
    const recordId = crypto.randomUUID()
    const deviceA = harness()
    const deviceB = harness()
    const baseline: EncryptedRecordEnvelope = { id: recordId, vaultId: VAULT, version: 1, createdAt: 1, updatedAt: 2, ciphertext: new Uint8Array(41).fill(1) }
    await deviceA.repo.saveRecord(baseline)
    await deviceB.repo.saveRecord(baseline)

    expect(await deviceA.repo.deleteRecord(VAULT, recordId, 1, 10)).toBe(true)
    expect(await deviceB.repo.deleteRecord(VAULT, recordId, 1, 20)).toBe(true)

    deviceA.pushScript.push((request) => ({
      ok: true, httpStatus: 200,
      body: { results: request.operations.map((op) => ({ operation_id: op.operation_id, status: 'applied', record_version: 2, change_seq: 1, format_version: null, created_at_ms: null, updated_at_ms: null, deleted_at_ms: 10, ciphertext_b64: null })) },
    }))
    expect(await deviceA.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', acknowledged: 1 })

    deviceB.pushScript.push((request) => ({
      ok: true, httpStatus: 409,
      body: { results: request.operations.map((op) => ({ operation_id: op.operation_id, status: 'conflict', record_version: 2, change_seq: null, format_version: null, created_at_ms: null, updated_at_ms: null, deleted_at_ms: 10, ciphertext_b64: null })) },
    }))
    expect(await deviceB.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', rejected: 1 })

    const [conflict] = await deviceB.repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'push', remoteDeletedAtMs: 10 })

    // Resolving keep-remote on a delete-vs-delete conflict: both sides already agree the
    // record is gone, so this just adopts the server's own tombstone version.
    const resolved = await deviceB.repo.resolveConflict(VAULT, conflict?.conflictId ?? '', 'keep-remote', 100)
    expect(resolved).toEqual({ status: 'resolved', recordId })
    expect(await deviceB.repo.getRecord(VAULT, recordId)).toBeNull()
    const tombstone = (await deviceB.repo.getTombstones(VAULT)).find((row) => row.recordId === recordId)
    expect(tombstone?.recordVersion).toBe(2)
  })

  it('scenario 4b: device A edits while device B deletes the same record concurrently', async () => {
    const recordId = crypto.randomUUID()
    const deviceA = harness()
    const deviceB = harness()
    const baseline: EncryptedRecordEnvelope = { id: recordId, vaultId: VAULT, version: 1, createdAt: 1, updatedAt: 2, ciphertext: new Uint8Array(41).fill(1) }
    await deviceA.repo.saveRecord(baseline)
    await deviceB.repo.saveRecord(baseline)

    const editByA: EncryptedRecordEnvelope = { ...baseline, version: 2, updatedAt: 10, ciphertext: new Uint8Array(41).fill(100) }
    await deviceA.repo.saveRecordIfVersionMatches(editByA, 1)
    expect(await deviceB.repo.deleteRecord(VAULT, recordId, 1, 20)).toBe(true)

    // Device A's edit reaches the server first.
    deviceA.pushScript.push((request) => ({
      ok: true, httpStatus: 200,
      body: { results: request.operations.map((op) => {
        if (op.kind !== 'upsert') throw new Error('expected an upsert operation')
        return { operation_id: op.operation_id, status: 'applied', record_version: 2, change_seq: 1, format_version: 1, created_at_ms: op.created_at_ms, updated_at_ms: op.updated_at_ms, deleted_at_ms: null, ciphertext_b64: op.ciphertext_b64 }
      }) },
    }))
    expect(await deviceA.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // Device B's delete, based on the same now-stale version, is rejected — a delete can
    // never silently destroy content neither device had actually agreed on yet.
    deviceB.pushScript.push((request) => ({
      ok: true, httpStatus: 409,
      body: { results: request.operations.map((op) => ({ operation_id: op.operation_id, status: 'conflict', record_version: 2, change_seq: null, format_version: 1, created_at_ms: editByA.createdAt, updated_at_ms: editByA.updatedAt, deleted_at_ms: null, ciphertext_b64: encodeBase64(editByA.ciphertext) })) },
    }))
    expect(await deviceB.coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed', rejected: 1 })

    // Device B's local tombstone — its own decision to delete — is preserved exactly as it
    // was, pending explicit resolution; never silently discarded, never silently applied.
    expect(await deviceB.repo.getTombstones(VAULT)).toHaveLength(1)
    const [conflict] = await deviceB.repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'push', remoteVersion: 2 })
    expect(conflict?.remoteCiphertext).toEqual(editByA.ciphertext)

    // Device B decides to keep the remote edit instead of its own delete.
    const resolved = await deviceB.repo.resolveConflict(VAULT, conflict?.conflictId ?? '', 'keep-remote', 100)
    expect(resolved).toEqual({ status: 'resolved', recordId })
    expect((await deviceB.repo.getRecord(VAULT, recordId))?.ciphertext).toEqual(editByA.ciphertext)
    expect(await deviceB.repo.getTombstones(VAULT)).toEqual([])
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
