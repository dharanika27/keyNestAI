// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { EncryptedRecordEnvelope, SyncWirePullResponse, SyncWirePushRequest } from '@keynest/shared'
import { IndexedDbVaultRepository, type PublicationCandidateSnapshotEntry } from '../../storage/indexedDbRepository'
import { sha256HexDigest } from '../../storage/hash'
import { openRaw, putRows, uniqueDbName, uuidFor } from '../../storage/__tests__/rawIndexedDb'
import { PullTransportError, type PushTransportResult, type SyncTransport } from '../syncTransport'
import { SyncCoordinator, type LockManager } from '../syncCoordinator'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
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

type PullStep = SyncWirePullResponse | PullTransportError | Error

interface Harness {
  repo: IndexedDbVaultRepository
  name: string
  locks: LockManager & { held: Set<string> }
  pullCursors: (string | null)[]
  pullScript: PullStep[]
  pushCalls: SyncWirePushRequest[]
  coordinator: SyncCoordinator
}

async function harness(): Promise<Harness> {
  const name = uniqueDbName('confirm-coord')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  const locks = fakeLocks()
  const pullCursors: (string | null)[] = []
  const pullScript: PullStep[] = []
  const pushCalls: SyncWirePushRequest[] = []

  const transport: SyncTransport = {
    async push(_vault, request) {
      pushCalls.push(request)
      const result: PushTransportResult = { ok: true, httpStatus: 200, body: { results: [] } }
      return result
    },
    async pullPage(_vault, cursor) {
      pullCursors.push(cursor)
      const step = pullScript.shift()
      if (step === undefined) throw new Error('no scripted pull result')
      if (step instanceof Error) throw step
      return step
    },
  }

  const coordinator = new SyncCoordinator({ repository: repo, transport, locks, now: () => 10_000, random: () => 0.5 })
  return { repo, name, locks, pullCursors, pullScript, pushCalls, coordinator }
}

async function forceLineageState(name: string, recordId: string, state: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const db = await openRaw(name)
  const existing = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction('recordLineage', 'readonly').objectStore('recordLineage').get([VAULT, recordId])
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  await putRows(db, 'recordLineage', [{ ...(existing as Record<string, unknown>), state, ...overrides }])
  db.close()
}

/** Seeds a candidate and runs one real, completing verification pass over it, through the
 * repository directly — the coordinator's own pull/push machinery is not needed to set this up. */
async function makeCandidateWithCompletedPass(h: Harness, recordId: string, version = 1): Promise<void> {
  await h.repo.saveRecord(envelope(recordId, version))
  await forceLineageState(h.name, recordId, 'unverified')
  const pass = await h.repo.startVerificationPass(VAULT, 1000)
  // An empty, immediately-completing page: the vault's whole server history is sequence
  // zero, so end_of_stream at zero matches a snapshot of zero.
  const result = await h.repo.applyVerificationPage(VAULT, pass.passId, {
    snapshot_seq: 0, cursor: 'end-0', changes: [], has_more: false, end_of_stream: true,
  }, 1001)
  expect(result).toEqual({ complete: true, lastSeq: 0 })
}

async function snapshotFor(h: Harness, recordId: string): Promise<PublicationCandidateSnapshotEntry[]> {
  const record = await h.repo.getRecord(VAULT, recordId)
  if (!record) throw new Error(`expected a live record for ${recordId}`)
  return [{ recordId, version: record.version, ciphertextDigestHex: await sha256HexDigest(record.ciphertext) }]
}

function emptyPage(snapshot: number, cursor: string): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes: [], has_more: false, end_of_stream: true }
}

describe('SyncCoordinator.confirmPublication — ordering: probe runs after the confirm action, before storage', () => {
  it('confirms through the repository only when the post-confirm probe reports fresh', async () => {
    const h = await harness()
    const id = uuidFor('confirm-fresh')
    await makeCandidateWithCompletedPass(h, id)
    // The probe is run against the pass's own end sequence (3, from the completing page above).
    h.pullScript.push(emptyPage(0, 'end-0'))

    const outcome = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))

    expect(outcome).toMatchObject({ status: 'confirmed', epoch: 1 })
    expect(h.pullCursors).toEqual(['end-0'])
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('publishing')
  })

  it('refuses with not-fresh and never calls the repository when the probe finds a later change', async () => {
    const h = await harness()
    const id = uuidFor('confirm-stale-probe')
    await makeCandidateWithCompletedPass(h, id)
    h.pullScript.push({ snapshot_seq: 1, cursor: 'end-1', changes: [{
      change_seq: 4, operation_id: 'upsert:other:device:1', record_id: 'other', version: 1, base_version: null,
      kind: 'upsert', format_version: 1, created_at_ms: 1, updated_at_ms: 1, deleted_at_ms: null, ciphertext_b64: null,
    }], has_more: false, end_of_stream: true })

    const outcome = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))

    expect(outcome).toEqual({ status: 'not-fresh', reason: 'changes-after-scan' })
    // Nothing was touched: the candidate is still exactly a candidate, nothing enqueued.
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('candidate')
    expect(await h.repo.getOutboxOperations()).toEqual([])
  })

  it('refuses with not-fresh when a transport failure interrupts the probe, and calls the repository exactly never', async () => {
    const h = await harness()
    const id = uuidFor('confirm-probe-fails')
    await makeCandidateWithCompletedPass(h, id)
    h.pullScript.push(new PullTransportError(503))

    const outcome = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))

    expect(outcome).toEqual({ status: 'not-fresh', reason: 'probe-503' })
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('candidate')
  })

  it('refuses with not-fresh, no-complete-pass when no verification pass has ever completed', async () => {
    const h = await harness()
    const id = uuidFor('confirm-no-pass')
    await h.repo.saveRecordIfVersionMatches(envelope(id, 1), null)

    const outcome = await h.coordinator.confirmPublication(VAULT, [{ recordId: id, version: 1, ciphertextDigestHex: 'a'.repeat(64) }])

    expect(outcome).toEqual({ status: 'not-fresh', reason: 'no-complete-pass' })
    expect(h.pullCursors).toEqual([]) // the probe itself never ran: there was nothing to probe against
  })
})

describe('SyncCoordinator.confirmPublication — ownership', () => {
  it('refuses as locked-elsewhere when another tab holds the vault lock, and runs no probe at all', async () => {
    const h = await harness()
    const id = uuidFor('confirm-locked')
    await makeCandidateWithCompletedPass(h, id)
    h.locks.held.add(`keynest-sync:${VAULT}`)

    const outcome = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))

    expect(outcome).toEqual({ status: 'locked-elsewhere' })
    expect(h.pullCursors).toEqual([])
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('candidate')
  })

  it('still confirms once the other tab releases the lock', async () => {
    const h = await harness()
    const id = uuidFor('confirm-after-release')
    await makeCandidateWithCompletedPass(h, id)
    h.pullScript.push(emptyPage(0, 'end-0'))
    h.locks.held.add(`keynest-sync:${VAULT}`)

    const blocked = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))
    expect(blocked).toEqual({ status: 'locked-elsewhere' })

    h.locks.held.delete(`keynest-sync:${VAULT}`)
    const outcome = await h.coordinator.confirmPublication(VAULT, await snapshotFor(h, id))
    expect(outcome).toMatchObject({ status: 'confirmed' })
  })
})
