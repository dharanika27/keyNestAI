// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { encodeBase64, upsertOperationId, type EncryptedRecordEnvelope } from '@keynest/shared'
import { IndexedDbVaultRepository, type PublicationCandidateSnapshotEntry } from '../indexedDbRepository'
import { sha256HexDigest } from '../hash'
import { openRaw, putRows, uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function envelope(id: string, version: number, fill = version): EncryptedRecordEnvelope {
  return { id, vaultId: VAULT, version, createdAt: 10, updatedAt: 20 + version, ciphertext: new Uint8Array(41).fill(fill) }
}

async function freshRepo(): Promise<{ name: string; repo: IndexedDbVaultRepository }> {
  const name = uniqueDbName('publication')
  const repo = new IndexedDbVaultRepository(name)
  await repo.getOutboxOperations()
  return { name, repo }
}

/** Forces one record's lineage row to a given state directly, the same shortcut
 * verificationStorage.test.ts already establishes for building unverified fixtures. */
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

/** Seeds `recordId` as a live record with no outbox history, then grants it candidate
 * status through one real, completing verification pass — exercising the whole real path
 * from unverified to candidate, not a hand-constructed lineage row. */
async function makeCandidates(
  repo: IndexedDbVaultRepository,
  name: string,
  specs: readonly { recordId: string; version: number; fill?: number }[],
): Promise<number> {
  for (const spec of specs) {
    await repo.saveRecord(envelope(spec.recordId, spec.version, spec.fill ?? spec.version))
    await forceLineageState(name, spec.recordId, 'unverified')
  }
  const pass = await repo.startVerificationPass(VAULT, 1000)
  const result = await repo.applyVerificationPage(VAULT, pass.passId, {
    snapshot_seq: 0, cursor: 'c0', changes: [], has_more: false, end_of_stream: true,
  }, 1001)
  expect(result).toEqual({ complete: true, lastSeq: 0 })
  return pass.passId
}

async function snapshotFor(repo: IndexedDbVaultRepository, recordId: string): Promise<PublicationCandidateSnapshotEntry> {
  const record = await repo.getRecord(VAULT, recordId)
  if (!record) throw new Error(`expected a live record for ${recordId}`)
  return { recordId, version: record.version, ciphertextDigestHex: await sha256HexDigest(record.ciphertext) }
}

describe('confirmPublication — the successful path', () => {
  it('renumbers each candidate to version 1, enqueues its baseline create, and sets lineage to publishing', async () => {
    const { name, repo } = await freshRepo()
    const a = uuidFor('confirm-a')
    const b = uuidFor('confirm-b')
    await makeCandidates(repo, name, [{ recordId: a, version: 3, fill: 11 }, { recordId: b, version: 1, fill: 22 }])
    const snapshot = [await snapshotFor(repo, a), await snapshotFor(repo, b)]

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toEqual({ status: 'confirmed', epoch: 1, recordIds: [a, b] })
    // Renumbering changes only `version`; createdAt/updatedAt and the ciphertext are the
    // original record's, not recomputed as if the record were freshly created at version 1.
    for (const [recordId, originalVersion, fill] of [[a, 3, 11], [b, 1, 22]] as const) {
      expect(await repo.getRecord(VAULT, recordId)).toEqual({ ...envelope(recordId, originalVersion, fill), version: 1 })
      expect(await repo.getLineage(VAULT, recordId)).toMatchObject({
        state: 'publishing', epoch: 1, originalVersion, publishedVersion: 1,
      })
    }
    const outbox = await repo.getOutboxOperations()
    expect(outbox.map((row) => row.operationId).sort()).toEqual([upsertOperationId(VAULT, a, 1), upsertOperationId(VAULT, b, 1)].sort())
    for (const row of outbox) {
      expect(row).toMatchObject({ kind: 'upsert', recordVersion: 1, state: 'pending', origin: 'publication', publicationEpoch: 1 })
    }
    expect((await repo.getSyncCheckpoint(VAULT))?.lastPublicationEpoch).toBe(1)
  })

  it('uses the AEAD-preserving ciphertext unchanged — renumbering writes back exactly what was read', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('confirm-ciphertext')
    await makeCandidates(repo, name, [{ recordId: id, version: 5, fill: 77 }])
    const snapshot = [await snapshotFor(repo, id)]

    await repo.confirmPublication(VAULT, snapshot, 2000)

    const record = await repo.getRecord(VAULT, id)
    expect(record?.ciphertext).toEqual(new Uint8Array(41).fill(77))
  })

  it('assigns a new, higher epoch on a later confirmation of a different candidate', async () => {
    const { name, repo } = await freshRepo()
    const first = uuidFor('epoch-first')
    await makeCandidates(repo, name, [{ recordId: first, version: 2 }])
    await repo.confirmPublication(VAULT, [await snapshotFor(repo, first)], 1000)
    await repo.markInFlight(VAULT, [upsertOperationId(VAULT, first, 1)])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: upsertOperationId(VAULT, first, 1), recordVersion: 1, changeSeq: 1 }], 1500)

    const second = uuidFor('epoch-second')
    const pass2 = await (async () => {
      await repo.saveRecord(envelope(second, 4))
      await forceLineageState(name, second, 'unverified')
      const pass = await repo.startVerificationPass(VAULT, 2000)
      await repo.applyVerificationPage(VAULT, pass.passId, { snapshot_seq: 0, cursor: 'c1', changes: [], has_more: false, end_of_stream: true }, 2001)
      return pass.passId
    })()
    expect(pass2).toBeGreaterThan(1)
    const result = await repo.confirmPublication(VAULT, [await snapshotFor(repo, second)], 3000)

    expect(result).toMatchObject({ status: 'confirmed', epoch: 2 })
  })
})

describe('confirmPublication — refuses as a whole, writes nothing on refusal', () => {
  it('refuses with no-completed-verification and changes nothing when no pass has ever completed', async () => {
    const { repo } = await freshRepo()
    const id = uuidFor('never-verified')
    await repo.saveRecordIfVersionMatches(envelope(id, 1), null)
    const snapshot: PublicationCandidateSnapshotEntry[] = [{ recordId: id, version: 1, ciphertextDigestHex: 'a'.repeat(64) }]

    const result = await repo.confirmPublication(VAULT, snapshot, 1000)

    expect(result).toEqual({ status: 'refused', reason: 'no-completed-verification' })
    expect((await repo.getLineage(VAULT, id))?.state).toBe('native')
  })

  it('refuses an empty snapshot outright', async () => {
    const { repo } = await freshRepo()
    expect(await repo.confirmPublication(VAULT, [], 1000)).toEqual({ status: 'refused', reason: 'empty-snapshot' })
  })

  it('refuses a snapshot naming the same record ID twice', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('dup-record')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const entry = await snapshotFor(repo, id)

    expect(await repo.confirmPublication(VAULT, [entry, entry], 2000)).toEqual({ status: 'refused', reason: 'duplicate-record-id' })
  })

  it('refuses while a verification pass is running or incomplete, and leaves candidates untouched', async () => {
    const { name, repo } = await freshRepo()
    const granted = uuidFor('refuse-paused-granted')
    await makeCandidates(repo, name, [{ recordId: granted, version: 1 }])
    const snapshot = [await snapshotFor(repo, granted)]

    const newUnverified = uuidFor('refuse-paused-new')
    await repo.saveRecord(envelope(newUnverified, 1))
    await forceLineageState(name, newUnverified, 'unverified')
    await repo.startVerificationPass(VAULT, 2000) // starts a second pass; it stays 'running' with no page applied

    const result = await repo.confirmPublication(VAULT, snapshot, 2500)

    expect(result).toEqual({ status: 'refused', reason: 'verification-paused' })
    expect((await repo.getLineage(VAULT, granted))?.state).toBe('candidate')
    expect(await repo.getOutboxOperations()).toEqual([])
  })

  it('refuses with ineligible-candidates and detail when the record was edited after the snapshot was taken', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('edited-after-snapshot')
    await makeCandidates(repo, name, [{ recordId: id, version: 2, fill: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    // The record is edited (still unverified/candidate, so this commits without enqueueing).
    await repo.saveRecordIfVersionMatches(envelope(id, 3, 9), 2)

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    if (result.status !== 'refused' || !result.ineligible) throw new Error('expected ineligible detail')
    expect(result.ineligible).toEqual([{ recordId: id, reasons: ['version-changed', 'ciphertext-changed'] }])
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 3, 9))
    expect((await repo.getLineage(VAULT, id))?.state).toBe('candidate')
  })

  it('refuses with ineligible-candidates when the record was deleted after the snapshot was taken', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('deleted-after-snapshot')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    await repo.deleteRecord(VAULT, id, 1, 1900)

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    expect(await repo.getTombstones(VAULT)).toEqual([{ vaultId: VAULT, recordId: id, recordVersion: 1, deletedAt: 1900 }])
    expect(await repo.getOutboxOperations()).toEqual([])
  })

  it('refuses when the record was deleted and recreated at the same version with different content', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('recreated-same-version')
    await makeCandidates(repo, name, [{ recordId: id, version: 1, fill: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    await repo.deleteRecord(VAULT, id, 1, 1800)
    expect(await repo.saveRecordIfVersionMatches(envelope(id, 1, 99), null)).toBe(true)

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    // Re-created as a genuinely new record: lineage is back to unverified (publication design
    // §3), not a live candidate at all, so this fails well before any byte comparison matters.
    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 1, 99))
  })

  it('refuses a record that has drifted to remoteKnownDiverged since the snapshot', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('diverged-after-snapshot')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    await forceLineageState(name, id, 'remoteKnownDiverged', { remoteVersion: 9 })

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    expect(await repo.getOutboxOperations()).toEqual([])
  })

  it('refuses a record with an injected unresolved conflict, defense in depth against corruption', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('conflicted-candidate')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    const db = await openRaw(name)
    await putRows(db, 'conflictRecords', [{
      conflictId: `push:bogus:${id}`, vaultId: VAULT, recordId: id, localVersion: 1, remoteVersion: 2,
      detectedAt: 1, status: 'unresolved', source: 'push', reason: 'conflict',
      localCiphertext: null, remoteCiphertext: null, remoteDeletedAtMs: null,
    }])
    db.close()

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    if (result.status !== 'refused' || !result.ineligible) throw new Error('expected ineligible detail')
    expect(result.ineligible[0]?.reasons).toContain('unresolved-conflict')
  })

  it('refuses a record with an injected stray outbox row, defense in depth against corruption', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('stray-outbox-candidate')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const snapshot = [await snapshotFor(repo, id)]
    const db = await openRaw(name)
    await putRows(db, 'syncOutbox', [{
      operationId: `upsert:${VAULT}:${id}:99`, vaultId: VAULT, recordId: id, kind: 'upsert', recordVersion: 99,
      enqueueSeq: 999, state: 'pending', createdAtMs: 1, updatedAtMs: 1, deletedAtMs: null,
      ciphertext: new Uint8Array(41), attemptCount: 0, lastAttemptAt: null, nextAttemptAt: null,
      lastError: null, reviewReason: null,
    }])
    db.close()

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result).toMatchObject({ status: 'refused', reason: 'ineligible-candidates' })
    if (result.status !== 'refused' || !result.ineligible) throw new Error('expected ineligible detail')
    expect(result.ineligible[0]?.reasons).toContain('has-outbox-row')
  })

  it('refuses the whole batch, with nothing written, when one of several candidates is stale', async () => {
    const { name, repo } = await freshRepo()
    const ok = uuidFor('batch-ok')
    const stale = uuidFor('batch-stale')
    await makeCandidates(repo, name, [{ recordId: ok, version: 1 }, { recordId: stale, version: 1 }])
    const snapshot = [await snapshotFor(repo, ok), await snapshotFor(repo, stale)]
    await repo.saveRecordIfVersionMatches(envelope(stale, 2, 9), 1)

    const result = await repo.confirmPublication(VAULT, snapshot, 2000)

    expect(result.status).toBe('refused')
    // Neither record was touched — not even the one that was still perfectly eligible.
    expect((await repo.getLineage(VAULT, ok))?.state).toBe('candidate')
    expect((await repo.getRecord(VAULT, ok))?.version).toBe(1)
    expect(await repo.getOutboxOperations()).toEqual([])
    expect((await repo.getSyncCheckpoint(VAULT))?.lastPublicationEpoch ?? null).toBeNull()
  })
})

describe('confirmPublication — only one active epoch per vault', () => {
  it('refuses a second confirmation while the first epoch is still publishing', async () => {
    const { name, repo } = await freshRepo()
    const first = uuidFor('one-epoch-first')
    const second = uuidFor('one-epoch-second')
    await makeCandidates(repo, name, [{ recordId: first, version: 1 }, { recordId: second, version: 1 }])
    const firstSnapshot = [await snapshotFor(repo, first)]
    const secondSnapshot = [await snapshotFor(repo, second)]

    expect(await repo.confirmPublication(VAULT, firstSnapshot, 2000)).toMatchObject({ status: 'confirmed' })
    const result = await repo.confirmPublication(VAULT, secondSnapshot, 2100)

    expect(result).toEqual({ status: 'refused', reason: 'epoch-already-active' })
    expect((await repo.getLineage(VAULT, second))?.state).toBe('candidate')
  })

  it('refuses re-confirming the exact same already-published candidate (duplicate confirmation)', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('duplicate-confirm')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    const snapshot = [await snapshotFor(repo, id)]

    expect(await repo.confirmPublication(VAULT, snapshot, 2000)).toMatchObject({ status: 'confirmed', epoch: 1 })
    const retry = await repo.confirmPublication(VAULT, snapshot, 2100)

    expect(retry).toEqual({ status: 'refused', reason: 'epoch-already-active' })
    // The outbox still has exactly the one baseline operation from the first confirmation.
    expect(await repo.getOutboxOperations()).toHaveLength(1)
  })

  it('lets exactly one of two concurrent confirmations for different candidates in the same vault succeed', async () => {
    const { name, repo } = await freshRepo()
    const a = uuidFor('race-a')
    const b = uuidFor('race-b')
    await makeCandidates(repo, name, [{ recordId: a, version: 1 }, { recordId: b, version: 1 }])
    const snapshotA = [await snapshotFor(repo, a)]
    const snapshotB = [await snapshotFor(repo, b)]

    const [resultA, resultB] = await Promise.all([
      repo.confirmPublication(VAULT, snapshotA, 2000),
      repo.confirmPublication(VAULT, snapshotB, 2001),
    ])

    const statuses = [resultA.status, resultB.status].sort()
    expect(statuses).toEqual(['confirmed', 'refused'])
    const confirmed = resultA.status === 'confirmed' ? resultA : resultB
    const refused = resultA.status === 'refused' ? resultA : resultB
    expect(confirmed).toMatchObject({ epoch: 1 })
    expect(refused).toMatchObject({ reason: 'epoch-already-active' })
    // Exactly one candidate ended up publishing; the other is untouched and still a candidate.
    const publishedId = confirmed.status === 'confirmed' ? confirmed.recordIds[0] : undefined
    const untouchedId = publishedId === a ? b : a
    expect((await repo.getLineage(VAULT, untouchedId))?.state).toBe('candidate')
    expect((await repo.getLineage(VAULT, publishedId as string))?.state).toBe('publishing')
  })
})

describe('confirmPublication — crash recovery, lost response, and stable operation IDs', () => {
  it('survives reopen: the baseline operation keeps its ID and can still be acknowledged', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('crash-recovery')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    await repo.confirmPublication(VAULT, [await snapshotFor(repo, id)], 2000)
    const operationId = upsertOperationId(VAULT, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    // Simulates a restart: a brand new repository instance, same database.
    const reopened = new IndexedDbVaultRepository(name)
    expect(await reopened.recoverInFlight(VAULT)).toBe(1)
    expect((await reopened.getOutboxOperations())[0]).toMatchObject({ operationId, state: 'pending' })

    await reopened.markInFlight(VAULT, [operationId])
    await reopened.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId, recordVersion: 1, changeSeq: 1 }], 3000)

    expect(await reopened.getOutboxOperations()).toEqual([])
    expect((await reopened.getLineage(VAULT, id))?.state).toBe('published')
  })

  it('acknowledges a lost-response echo for a baseline create exactly once, under the same operation ID', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('baseline-lost-response')
    await makeCandidates(repo, name, [{ recordId: id, version: 1, fill: 3 }])
    await repo.confirmPublication(VAULT, [await snapshotFor(repo, id)], 2000)
    const operationId = upsertOperationId(VAULT, id, 1)
    await repo.markInFlight(VAULT, [operationId])
    await repo.releaseInFlight(VAULT, [operationId], 'network') // the server applied it, but the response was lost

    const echo = {
      change_seq: 1, operation_id: operationId, record_id: id, version: 1, base_version: null,
      kind: 'upsert' as const, format_version: 1 as const, created_at_ms: 10, updated_at_ms: 21,
      deleted_at_ms: null, ciphertext_b64: encodeBase64(new Uint8Array(41).fill(3)),
    }
    await repo.applyPullPage(VAULT, { snapshot_seq: 1, cursor: 'c1', changes: [echo], has_more: false, end_of_stream: true }, 3000)

    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    expect((await repo.getLineage(VAULT, id))?.state).toBe('published')
  })
})

describe('confirmPublication — remote collision through the existing server-conflict path', () => {
  it('stores a conflict and marks the record publishBlocked, without overwriting the local or remote copy', async () => {
    const { name, repo } = await freshRepo()
    const id = uuidFor('baseline-collision')
    await makeCandidates(repo, name, [{ recordId: id, version: 1, fill: 5 }])
    await repo.confirmPublication(VAULT, [await snapshotFor(repo, id)], 2000)
    const operationId = upsertOperationId(VAULT, id, 1)
    await repo.markInFlight(VAULT, [operationId])

    await repo.applyPushOutcomes(VAULT, [{
      action: 'reject', operationId, reason: 'conflict',
      remote: {
        recordVersion: 1, formatVersion: 1, createdAtMs: 1, updatedAtMs: 2, deletedAtMs: null,
        ciphertextB64: encodeBase64(new Uint8Array(41).fill(6)),
      },
    }], 3000)

    expect((await repo.getLineage(VAULT, id))?.state).toBe('publishBlocked')
    expect(await repo.getRecord(VAULT, id)).toEqual(envelope(id, 1, 5)) // the local copy, untouched
    const [conflict] = await repo.getConflictRecords()
    expect(conflict).toMatchObject({ source: 'push', recordId: id, status: 'unresolved' })
    expect(conflict?.localCiphertext).toEqual(new Uint8Array(41).fill(5))
    expect(conflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(6))
  })
})

describe('confirmPublication — preserves everything unrelated to the candidates it publishes', () => {
  it('leaves other native records and their pending operations exactly as they were', async () => {
    const { name, repo } = await freshRepo()
    const unrelated = uuidFor('unrelated-native')
    await repo.saveRecordIfVersionMatches(envelope(unrelated, 1, 42), null)
    const unrelatedOp = upsertOperationId(VAULT, unrelated, 1)

    const id = uuidFor('confirm-with-unrelated')
    await makeCandidates(repo, name, [{ recordId: id, version: 1 }])
    await repo.confirmPublication(VAULT, [await snapshotFor(repo, id)], 2000)

    expect(await repo.getRecord(VAULT, unrelated)).toEqual(envelope(unrelated, 1, 42))
    expect((await repo.getLineage(VAULT, unrelated))?.state).toBe('native')
    const unrelatedRow = (await repo.getOutboxOperations()).find((row) => row.operationId === unrelatedOp)
    expect(unrelatedRow).toMatchObject({ state: 'pending', recordVersion: 1 })
  })
})
