// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { upsertOperationId, type EncryptedRecordEnvelope, type SyncWirePullResponse, type SyncWirePushRequest } from '@keynest/shared'
import { IndexedDbVaultRepository, type PublicationCandidateSnapshotEntry } from '../../storage/indexedDbRepository'
import { sha256HexDigest } from '../../storage/hash'
import { openRaw, putRows, uniqueDbName, uuidFor } from '../../storage/__tests__/rawIndexedDb'
import type { PushTransportResult, SyncTransport } from '../syncTransport'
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

interface Harness {
  repo: IndexedDbVaultRepository
  name: string
  locks: LockManager & { held: Set<string> }
  pullCalls: (string | null)[]
  pushCalls: SyncWirePushRequest[]
  coordinator: SyncCoordinator
}

function noNetworkTransport(h: Pick<Harness, 'pullCalls' | 'pushCalls'>): SyncTransport {
  return {
    async push(_vault, request) {
      h.pushCalls.push(request)
      const result: PushTransportResult = { ok: true, httpStatus: 200, body: { results: [] } }
      return result
    },
    async pullPage(_vault, cursor): Promise<SyncWirePullResponse> {
      h.pullCalls.push(cursor)
      return { snapshot_seq: 0, cursor: 'c0', changes: [], has_more: false, end_of_stream: true }
    },
  }
}

async function harness(): Promise<Harness> {
  const name = uniqueDbName('cancel-coord')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  const locks = fakeLocks()
  const h: Harness = { repo, name, locks, pullCalls: [], pushCalls: [], coordinator: undefined as unknown as SyncCoordinator }
  h.coordinator = new SyncCoordinator({ repository: repo, transport: noNetworkTransport(h), locks, now: () => 10_000, random: () => 0.5 })
  return h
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

async function confirmCandidate(h: Harness, recordId: string, version = 1): Promise<number> {
  await h.repo.saveRecord(envelope(recordId, version))
  await forceLineageState(h.name, recordId, 'unverified')
  const pass = await h.repo.startVerificationPass(VAULT, 1000)
  await h.repo.applyVerificationPage(VAULT, pass.passId, { snapshot_seq: 0, cursor: 'c0', changes: [], has_more: false, end_of_stream: true }, 1001)
  const record = await h.repo.getRecord(VAULT, recordId)
  if (!record) throw new Error('expected a live record')
  const snapshot: PublicationCandidateSnapshotEntry[] = [{ recordId, version: record.version, ciphertextDigestHex: await sha256HexDigest(record.ciphertext) }]
  const result = await h.repo.confirmPublication(VAULT, snapshot, 2000)
  if (result.status !== 'confirmed') throw new Error(`expected confirmation to succeed, got ${JSON.stringify(result)}`)
  return result.epoch
}

describe('SyncCoordinator.cancelPublication — recovers before deciding, makes no network call', () => {
  it('cancels a never-attempted candidate, confirmed and no network activity at any point', async () => {
    const h = await harness()
    const id = uuidFor('coord-cancel-simple')
    const epoch = await confirmCandidate(h, id, 1)

    const outcome = await h.coordinator.cancelPublication(VAULT, epoch)

    expect(outcome).toEqual({ status: 'cancelled', epoch, records: [{ recordId: id, outcome: 'reverted' }] })
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('candidate')
    expect(h.pullCalls).toEqual([])
    expect(h.pushCalls).toEqual([])
  })

  it('recovers a crashed in-flight baseline before classifying it, so it is correctly reported as attempted', async () => {
    const h = await harness()
    const id = uuidFor('coord-cancel-recovers')
    const epoch = await confirmCandidate(h, id, 1)
    const operationId = upsertOperationId(VAULT, id, 1)
    await h.repo.markInFlight(VAULT, [operationId])

    // A fresh coordinator and repository over the same database, simulating a reload after
    // the crash. cancelPublication must recover the stale in-flight row itself, the same way
    // a normal sync cycle already would, before it can correctly classify this operation.
    const reopenedRepo = new IndexedDbVaultRepository(h.name)
    const reopened: Harness = { ...h, repo: reopenedRepo }
    reopened.coordinator = new SyncCoordinator({ repository: reopenedRepo, transport: noNetworkTransport(reopened), locks: h.locks, now: () => 20_000, random: () => 0.5 })

    const outcome = await reopened.coordinator.cancelPublication(VAULT, epoch)

    expect(outcome).toEqual({ status: 'cancelled', epoch, records: [{ recordId: id, outcome: 'left-publishing', reason: 'attempted' }] })
    const [row] = await reopenedRepo.getOutboxOperations()
    expect(row).toMatchObject({ operationId, state: 'pending', attemptCount: 1 })
  })
})

describe('SyncCoordinator.cancelPublication — ownership', () => {
  it('refuses as locked-elsewhere when another tab holds the vault lock, and changes nothing', async () => {
    const h = await harness()
    const id = uuidFor('coord-cancel-locked')
    const epoch = await confirmCandidate(h, id, 1)
    h.locks.held.add(`keynest-sync:${VAULT}`)

    const outcome = await h.coordinator.cancelPublication(VAULT, epoch)

    expect(outcome).toEqual({ status: 'locked-elsewhere' })
    expect((await h.repo.getLineage(VAULT, id))?.state).toBe('publishing')
  })

  it('succeeds once the other tab releases the lock', async () => {
    const h = await harness()
    const id = uuidFor('coord-cancel-after-release')
    const epoch = await confirmCandidate(h, id, 1)
    h.locks.held.add(`keynest-sync:${VAULT}`)
    expect(await h.coordinator.cancelPublication(VAULT, epoch)).toEqual({ status: 'locked-elsewhere' })

    h.locks.held.delete(`keynest-sync:${VAULT}`)
    const outcome = await h.coordinator.cancelPublication(VAULT, epoch)

    expect(outcome).toEqual({ status: 'cancelled', epoch, records: [{ recordId: id, outcome: 'reverted' }] })
  })
})

describe('SyncCoordinator.cancelPublication — idempotent through the coordinator', () => {
  it('reports an empty result on a repeated cancellation of the same epoch', async () => {
    const h = await harness()
    const id = uuidFor('coord-cancel-repeat')
    const epoch = await confirmCandidate(h, id, 1)

    const first = await h.coordinator.cancelPublication(VAULT, epoch)
    const second = await h.coordinator.cancelPublication(VAULT, epoch)

    expect(first).toMatchObject({ status: 'cancelled', records: [{ recordId: id, outcome: 'reverted' }] })
    expect(second).toEqual({ status: 'cancelled', epoch, records: [] })
  })
})
