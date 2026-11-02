// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  encodeBase64,
  type EncryptedRecordEnvelope,
  type SyncWirePullChange,
  type SyncWirePullResponse,
  type SyncWirePushRequest,
} from '@keynest/shared'
import { IndexedDbVaultRepository } from '../../storage/indexedDbRepository'
import { LineageInconsistentError } from '../../storage/errors'
import { openRaw, putRows, uniqueDbName, uuidFor } from '../../storage/__tests__/rawIndexedDb'
import { PullTransportError, type PushTransportResult, type SyncTransport } from '../syncTransport'
import { SyncCoordinator, type LockManager, type VerificationLimits } from '../syncCoordinator'
import { assessFreshness } from '../freshness'
import type { RecordLineageRow, RecordLineageState } from '../../storage/schema'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

/** A scripted pull result. A function may advance the simulated clock before returning its page. */
type PullStep = SyncWirePullResponse | PullTransportError | Error | ((cursor: string | null) => SyncWirePullResponse)

interface Harness {
  repo: IndexedDbVaultRepository
  name: string
  clock: { t: number }
  locks: LockManager & { held: Set<string> }
  pullCursors: (string | null)[]
  pushCalls: SyncWirePushRequest[]
  pullScript: PullStep[]
  transport: SyncTransport
  coordinator: (overrides?: { verificationLimits?: Partial<VerificationLimits>; now?: () => number }) => SyncCoordinator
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

async function harness(): Promise<Harness> {
  const name = uniqueDbName('verification-coord')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  const clock = { t: 10_000 }
  const locks = fakeLocks()
  const pullCursors: (string | null)[] = []
  const pushCalls: SyncWirePushRequest[] = []
  const pullScript: PullStep[] = []

  const transport: SyncTransport = {
    async push(_vault, request) {
      pushCalls.push(request)
      const result: PushTransportResult = { ok: true, httpStatus: 200, body: { results: [] } }
      return result
    },
    async pullPage(_vault, cursor, limit) {
      pullCursors.push(cursor)
      void limit
      const step = pullScript.shift()
      if (typeof step === 'function') return step(cursor)
      if (step === undefined) return emptyPage(0, 'cursor-0')
      if (step instanceof Error) throw step
      return step
    },
  }

  const coordinator = (overrides: { verificationLimits?: Partial<VerificationLimits>; now?: () => number } = {}) =>
    new SyncCoordinator({
      repository: repo,
      transport,
      locks,
      now: overrides.now ?? (() => clock.t),
      random: () => 0.5,
      verificationLimits: overrides.verificationLimits,
    })

  return { repo, name, clock, locks, pullCursors, pushCalls, pullScript, transport, coordinator }
}

function emptyPage(snapshot: number, cursor: string): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes: [], has_more: false, end_of_stream: true }
}

function page(changes: SyncWirePullChange[], snapshot: number, cursor: string, overrides: Partial<SyncWirePullResponse> = {}): SyncWirePullResponse {
  return { snapshot_seq: snapshot, cursor, changes, has_more: false, end_of_stream: true, ...overrides }
}

function remoteUpsert(recordId: string, version: number, seq: number, fill: number): SyncWirePullChange {
  return {
    change_seq: seq,
    operation_id: `upsert:remote-device:${recordId}:${version}`,
    record_id: recordId,
    version,
    base_version: version > 1 ? version - 1 : null,
    kind: 'upsert',
    format_version: 1,
    created_at_ms: 10,
    updated_at_ms: 20 + version,
    deleted_at_ms: null,
    ciphertext_b64: encodeBase64(new Uint8Array(41).fill(fill)),
  }
}

function filler(seq: number): SyncWirePullChange {
  return remoteUpsert(uuidFor(`coord-filler-${seq}`), 1, seq, 1)
}

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

async function seedUnverified(h: Harness, id: string, fill = 1): Promise<void> {
  await h.repo.saveRecord(envelope(id, 1, fill))
  const db = await openRaw(h.name)
  const row: RecordLineageRow = {
    vaultId: VAULT, recordId: id, state: 'unverified' as RecordLineageState, epoch: null, originalVersion: null,
    publishedVersion: null, verifiedPass: null, remoteEvidenceSeq: null, remoteVersion: null, updatedAt: 1,
  }
  await putRows(db, 'recordLineage', [row])
  db.close()
}

describe('verification run through the coordinator', () => {
  it('completes a full scan in one run, grants candidates, and sends nothing', async () => {
    const h = await harness()
    const a = uuidFor('coord-a')
    await seedUnverified(h, a)
    h.pullScript.push(page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    const result = await coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'verification', outcome: 'complete', passId: 1, pages: 1, changes: 1 })
    expect(await h.repo.getLineage(VAULT, a)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
    expect(h.pushCalls).toHaveLength(0)
  })

  it('stops at the page limit, persists the pause, and resumes from the stored cursor', async () => {
    const h = await harness()
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator({ verificationLimits: { maxPagesPerRun: 1 } })
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ status: 'verification', outcome: 'incomplete', reason: 'page-limit', pages: 1 })
    expect(await h.repo.getVerificationState(VAULT)).toMatchObject({ status: 'incomplete', cursor: 'c1' })

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ status: 'verification', outcome: 'complete', pages: 1 })
    expect(h.pullCursors).toEqual([null, 'c1'])
  })

  it('stops at the change limit and resumes', async () => {
    const h = await harness()
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator({ verificationLimits: { maxChangesPerRun: 1 } })
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'incomplete', reason: 'change-limit', changes: 1 })
    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'complete' })
  })

  it('stops at the elapsed-time limit, and the next run resumes', async () => {
    const h = await harness()
    // The first page takes 70 seconds of simulated time, which is over the 60-second run limit.
    const slowPage = (): SyncWirePullResponse => {
      h.clock.t += 70_000
      return page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false })
    }
    h.pullScript.push(slowPage, page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator({ verificationLimits: { maxElapsedMsPerRun: 60_000 } })
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'incomplete', reason: 'time-limit' })
    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'complete' })
  })

  it('rejects limits that are not positive integers', async () => {
    const h = await harness()
    expect(() => h.coordinator({ verificationLimits: { maxPagesPerRun: 0 } })).toThrow(RangeError)
    expect(() => h.coordinator({ verificationLimits: { pageLimit: 1.5 } })).toThrow(RangeError)
  })
})

describe('cursor failures and malformed pages never grant candidates', () => {
  it('aborts on 410 mid-scan, grants nothing, and lets normal sync resume', async () => {
    const h = await harness()
    const a = uuidFor('coord-410')
    await seedUnverified(h, a)
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), new PullTransportError(410))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'aborted', reason: 'cursor-410' })
    expect(await h.repo.getLineage(VAULT, a)).toMatchObject({ state: 'unverified' })

    // The pass is no longer paused, so a normal run pulls and completes.
    expect(await coordinator.syncVault(VAULT)).toMatchObject({ status: 'completed' })
  })

  it('aborts on a cursor-ahead 409 without restarting the scan silently', async () => {
    const h = await harness()
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), new PullTransportError(409))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'aborted', reason: 'cursor-409' })
    expect(h.pullCursors).toEqual([null, 'c1'])
  })

  it('aborts on a malformed page, and the pass records the reason', async () => {
    const h = await harness()
    h.pullScript.push(new PullTransportError('malformed'))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'aborted', reason: 'protocol-violation' })
    expect(await h.repo.getVerificationState(VAULT)).toMatchObject({ status: 'aborted', abortReason: 'protocol-violation' })
  })

  it('aborts on a page that fails validation, without applying any of it', async () => {
    const h = await harness()
    h.pullScript.push(page([filler(2), filler(1)], 2, 'bad'))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'aborted', reason: 'payload-invalid' })
    expect(await h.repo.getRecord(VAULT, uuidFor('coord-filler-2'))).toBeNull()
  })

  it('treats a 401 as a paused pass that keeps its cursor', async () => {
    const h = await harness()
    h.pullScript.push(new PullTransportError(401))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'paused', reason: 'session-required' })
    expect(await h.repo.getVerificationState(VAULT)).toMatchObject({ status: 'running' })
  })

  it('treats a 404 (vault not registered with the server) as a distinct, named abort reason', async () => {
    const h = await harness()
    h.pullScript.push(new PullTransportError(404))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'aborted', reason: 'vault-unavailable' })
    expect(await h.repo.getVerificationState(VAULT)).toMatchObject({ status: 'aborted', abortReason: 'vault-unavailable' })
  })
})

describe('pause, recovery, and transient failure', () => {
  it('backs off a transient failure mid-pass, respects the retry time, and then completes', async () => {
    const h = await harness()
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), new PullTransportError('network'), page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)

    // Page one is applied, then the second request fails transiently. The run pauses with a retry time.
    const paused = await coordinator.syncVault(VAULT)
    expect(paused).toMatchObject({ outcome: 'paused', reason: 'network', retryAt: 10_500 })

    expect(await coordinator.syncVault(VAULT)).toEqual({ status: 'skipped', reason: 'backing-off' })
    h.clock.t = 10_500
    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'complete' })
  })

  it('recovers after a crash in the middle of a pass, from the last committed page', async () => {
    const h = await harness()
    const a = uuidFor('coord-crash')
    await seedUnverified(h, a)
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), new Error('process stopped'), page([filler(2)], 2, 'c2'))
    const first = h.coordinator()
    await first.startVerification(VAULT)
    // The process stops while the second page is being requested.
    await expect(first.syncVault(VAULT)).rejects.toThrow('process stopped')

    // A new coordinator, as after a reload: the pass and its cursor come from storage alone.
    const restarted = h.coordinator()
    expect(await h.repo.getVerificationState(VAULT)).toMatchObject({ status: 'running', cursor: 'c1', lastSeq: 1, pages: 1 })
    expect(await restarted.syncVault(VAULT)).toMatchObject({ outcome: 'complete' })
    expect(await h.repo.getLineage(VAULT, a)).toMatchObject({ state: 'candidate', verifiedPass: 1 })
    expect(h.pullCursors).toEqual([null, 'c1', 'c1'])
  })

  it('pauses normal sending while the pass runs, even with a queued local change', async () => {
    const h = await harness()
    await h.repo.saveRecordIfVersionMatches(envelope(uuidFor('queued-local'), 1), null)
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }))
    const coordinator = h.coordinator({ verificationLimits: { maxPagesPerRun: 1 } })
    await coordinator.startVerification(VAULT)

    const result = await coordinator.syncVault(VAULT)

    expect(result).toMatchObject({ status: 'verification', outcome: 'incomplete' })
    expect(h.pushCalls).toHaveLength(0)
    expect(await h.repo.getOutboxOperations()).toHaveLength(1)
  })

  it('keeps a local edit made between runs, and the candidate carries the edited content', async () => {
    const h = await harness()
    const a = uuidFor('coord-edit')
    await seedUnverified(h, a, 1)
    h.pullScript.push(page([filler(1)], 2, 'c1', { has_more: true, end_of_stream: false }), page([filler(2)], 2, 'c2'))
    const coordinator = h.coordinator({ verificationLimits: { maxPagesPerRun: 1 } })
    await coordinator.startVerification(VAULT)
    await coordinator.syncVault(VAULT)

    expect(await h.repo.saveRecordIfVersionMatches(envelope(a, 2, 8), 1)).toBe(true)
    expect(await coordinator.syncVault(VAULT)).toMatchObject({ outcome: 'complete' })

    expect(await h.repo.getRecord(VAULT, a)).toEqual(envelope(a, 2, 8))
    expect(await h.repo.getLineage(VAULT, a)).toMatchObject({ state: 'candidate' })
  })

  it('refuses a second tab that holds the vault lock, both for start and for a run', async () => {
    const h = await harness()
    h.locks.held.add(`keynest-sync:${VAULT}`)
    const coordinator = h.coordinator()

    expect(await coordinator.startVerification(VAULT)).toBeNull()
    expect(await coordinator.syncVault(VAULT)).toEqual({ status: 'skipped', reason: 'locked-elsewhere' })
    expect(await h.repo.getVerificationState(VAULT)).toBeNull()
  })

  it('refuses to start a pass while local lineage is inconsistent', async () => {
    const h = await harness()
    const db = await openRaw(h.name)
    await putRows(db, 'recordLineage', [{
      vaultId: VAULT, recordId: uuidFor('coord-orphan'), state: 'unverified', epoch: null, originalVersion: null,
      publishedVersion: null, verifiedPass: null, remoteEvidenceSeq: null, remoteVersion: null, updatedAt: 1,
    }])
    db.close()

    await expect(h.coordinator().startVerification(VAULT)).rejects.toBeInstanceOf(LineageInconsistentError)
  })
})

describe('freshness after a complete scan', () => {
  async function completedPass(h: Harness): Promise<void> {
    h.pullScript.push(page([filler(2)], 2, 'end-2'))
    const coordinator = h.coordinator()
    await coordinator.startVerification(VAULT)
    await coordinator.syncVault(VAULT)
  }

  it('is fresh when the probe after the scan end finds no change and the same snapshot', async () => {
    const h = await harness()
    await completedPass(h)
    h.pullScript.push(emptyPage(2, 'end-2'))

    expect(await h.coordinator().probeFreshness(VAULT)).toEqual({ fresh: true, reason: 'fresh' })
    expect(h.pullCursors.at(-1)).toBe('end-2')
  })

  it('is not fresh when a change arrived after the scan end', async () => {
    const h = await harness()
    await completedPass(h)
    h.pullScript.push(page([filler(3)], 3, 'end-3'))

    expect(await h.coordinator().probeFreshness(VAULT)).toEqual({ fresh: false, reason: 'changes-after-scan' })
  })

  it('is not fresh when the probe is refused by the server', async () => {
    const h = await harness()
    await completedPass(h)
    h.pullScript.push(new PullTransportError(409))

    expect(await h.coordinator().probeFreshness(VAULT)).toEqual({ fresh: false, reason: 'probe-409' })
  })

  it('is not fresh without a complete pass', async () => {
    const h = await harness()

    expect(await h.coordinator().probeFreshness(VAULT)).toEqual({ fresh: false, reason: 'no-complete-pass' })
  })
})

describe('assessFreshness', () => {
  it('distinguishes a current scan from later changes, a later snapshot, and a regressed snapshot', () => {
    expect(assessFreshness({ snapshot_seq: 5, changes: [] }, 5)).toEqual({ fresh: true, reason: 'fresh' })
    expect(assessFreshness({ snapshot_seq: 6, changes: [{}] }, 5)).toEqual({ fresh: false, reason: 'changes-after-scan' })
    expect(assessFreshness({ snapshot_seq: 6, changes: [] }, 5)).toEqual({ fresh: false, reason: 'snapshot-advanced' })
    expect(assessFreshness({ snapshot_seq: 4, changes: [] }, 5)).toEqual({ fresh: false, reason: 'snapshot-regressed' })
  })
})
