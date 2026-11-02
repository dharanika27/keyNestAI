// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { deleteOperationId, encodeBase64, upsertOperationId } from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { VaultUpgradeBlockedError } from '../errors'
import {
  createV1Stores,
  createV2Stores,
  openRaw,
  putRows,
  readAll,
  uniqueDbName,
  uuidFor,
} from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'

function v2Envelope(recordId: string, version: number, fill: number) {
  return {
    id: recordId,
    vaultId: VAULT,
    version,
    createdAt: 10,
    updatedAt: 20 + version,
    ciphertext: new Uint8Array(41).fill(fill),
  }
}

function v2Upsert(recordId: string, version: number, overrides: Record<string, unknown> = {}) {
  return {
    operationId: upsertOperationId(VAULT, recordId, version),
    vaultId: VAULT,
    recordId,
    kind: 'upsert',
    recordVersion: version,
    status: 'pending',
    attemptCount: 0,
    createdAt: 20 + version,
    lastAttemptAt: null,
    nextAttemptAt: null,
    lastError: null,
    envelope: v2Envelope(recordId, version, version),
    ...overrides,
  }
}

describe('V1 → V3 upgrade', () => {
  it('leaves records unenqueued and creates the outbox indexes', async () => {
    const dbName = uniqueDbName('v1-to-v3')
    const v1 = await openRaw(dbName, 1, createV1Stores)
    const envelope = { id: 'legacy', vaultId: VAULT, version: 2, createdAt: 1, updatedAt: 2, ciphertext: new Uint8Array(41).fill(5) }
    await putRows(v1, 'records', [envelope])
    v1.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getRecord(VAULT, 'legacy')).toEqual(envelope)
    // Records written before the outbox existed have no safe history to replay, so none is invented.
    expect(await repo.getOutboxOperations()).toEqual([])
    expect(await repo.getConflictRecords()).toEqual([])
    const plan = await repo.planPush(VAULT)
    expect(plan.batches).toEqual([])
  })
})

describe('V2 → V3 upgrade', () => {
  async function seedV2(dbName: string, outboxRows: unknown[]) {
    const db = await openRaw(dbName, 2, createV2Stores)
    const metadata = {
      vaultId: VAULT, formatVersion: 1, kdfSalt: new Uint8Array([1]),
      kdfTier: 'desktop_moderate', wrappedVaultKey: new Uint8Array([2]), createdAt: 5,
    }
    await putRows(db, 'vaultMetadata', [metadata])
    await putRows(db, 'records', [v2Envelope(uuidFor('rec-1'), 2, 2), v2Envelope(uuidFor('rec-2'), 3, 3)])
    await putRows(db, 'syncState', [{ vaultId: VAULT, formatVersion: 1, lastSuccessfulSyncAt: null, remoteCursor: 'cursor-kept', updatedAt: 5 }])
    await putRows(db, 'syncOutbox', outboxRows)
    return db
  }

  it('converts consistent history, holds inconsistent history, and quarantines malformed rows', async () => {
    const dbName = uniqueDbName('v2-to-v3')
    const db = await seedV2(dbName, [
      v2Upsert(uuidFor('rec-1'), 1),
      v2Upsert(uuidFor('rec-1'), 2, { status: 'retryable', attemptCount: 2, lastError: 'network', nextAttemptAt: 999 }),
      // No version 1 exists for rec-2, so its history cannot be replayed safely.
      v2Upsert(uuidFor('rec-2'), 3),
      { ...v2Upsert(uuidFor('rec-3'), 1), operationId: 'upsert:wrong:id:1' },
    ])
    db.close()

    const repo = new IndexedDbVaultRepository(dbName)
    const rows = await repo.listOutboxEntries(VAULT)

    expect(rows.map((row) => [row.recordId, row.recordVersion, row.state, row.enqueueSeq])).toEqual([
      [uuidFor('rec-1'), 1, 'pending', 1],
      [uuidFor('rec-1'), 2, 'pending', 2],
      [uuidFor('rec-2'), 3, 'held', 3],
    ])
    expect(rows[2]?.reviewReason).toBe('upsert-chain-gap')
    expect(rows[1]).toMatchObject({ attemptCount: 2, lastError: 'network', nextAttemptAt: 999 })
    expect(rows[0]).not.toHaveProperty('envelope')

    // The malformed row is moved to quarantine verbatim, never deleted.
    const quarantine = await repo.getQuarantinedOutbox()
    expect(quarantine).toHaveLength(1)
    expect(quarantine[0]).toMatchObject({
      reason: 'operation-id-mismatch',
      raw: { operationId: 'upsert:wrong:id:1' },
    })
    expect((await repo.getOutboxOperations()).some((row) => row.operationId === 'upsert:wrong:id:1')).toBe(false)

    // Records, checkpoints, and metadata survive unchanged.
    expect(await repo.getRecord(VAULT, uuidFor('rec-1'))).toEqual(v2Envelope(uuidFor('rec-1'), 2, 2))
    expect(await repo.getRecord(VAULT, uuidFor('rec-2'))).toEqual(v2Envelope(uuidFor('rec-2'), 3, 3))
    // The legacy cursor is incompatible with a fresh pull, so it is dropped. Pending work is not.
    expect(await repo.getSyncCheckpoint(VAULT)).toMatchObject({ remoteCursor: null, lastChangeSeq: 0 })
    expect((await repo.getVaultMetadata(VAULT))?.wrappedVaultKey).toEqual(new Uint8Array([2]))

    // Only the consistent head of rec-1 is planned; the held record is not sent.
    const plan = await repo.planPush(VAULT)
    expect(plan.batches.flatMap((batch) => batch.entries.map((entry) => entry.operationId)))
      .toEqual([upsertOperationId(VAULT, uuidFor('rec-1'), 1)])
  })

  it('lets the first pull after migration start a fresh stream despite the legacy cursor', async () => {
    const dbName = uniqueDbName('v2-first-pull')
    const db = await seedV2(dbName, [v2Upsert(uuidFor('rec-1'), 1)])
    db.close()

    const repo = new IndexedDbVaultRepository(dbName)
    const remoteRecord = uuidFor('rec-9')
    const change = (seq: number) => ({
      change_seq: seq,
      operation_id: upsertOperationId(VAULT, remoteRecord, seq),
      record_id: remoteRecord,
      version: seq,
      base_version: seq > 1 ? seq - 1 : null,
      kind: 'upsert' as const,
      format_version: 1 as const,
      created_at_ms: 10,
      updated_at_ms: 20 + seq,
      deleted_at_ms: null,
      ciphertext_b64: encodeBase64(new Uint8Array(41).fill(seq)),
    })

    // With the legacy cursor kept, this pull would fail the end-of-stream check on every poll.
    const lastSeq = await repo.applyPullPage(VAULT, {
      snapshot_seq: 2, cursor: 'fresh-cursor', changes: [change(1), change(2)], has_more: false, end_of_stream: true,
    }, 3000)

    expect(lastSeq).toBe(2)
    expect(await repo.getSyncCheckpoint(VAULT)).toMatchObject({ lastChangeSeq: 2, remoteCursor: 'fresh-cursor' })
    // Pending local work from before the upgrade is still queued.
    expect(await repo.getOutboxOperations()).toHaveLength(1)
  })

  it('does not change converted rows or re-quarantine on a second open', async () => {
    const dbName = uniqueDbName('v2-reopen')
    const db = await seedV2(dbName, [v2Upsert(uuidFor('rec-1'), 1), { ...v2Upsert(uuidFor('rec-3'), 1), operationId: 'bad' }])
    db.close()

    const first = new IndexedDbVaultRepository(dbName)
    const before = await first.getOutboxOperations()
    const quarantineBefore = await first.getQuarantinedOutbox()
    const second = new IndexedDbVaultRepository(dbName)
    expect(await second.getOutboxOperations()).toEqual(before)
    expect(await second.getQuarantinedOutbox()).toHaveLength(quarantineBefore.length)
  })

  it('converts a delete at the chain tail when the tombstone matches', async () => {
    const dbName = uniqueDbName('v2-delete')
    const db = await openRaw(dbName, 2, createV2Stores)
    await putRows(db, 'syncOutbox', [
      v2Upsert(uuidFor('rec-d'), 1),
      {
        operationId: deleteOperationId(VAULT, uuidFor('rec-d'), 1), vaultId: VAULT, recordId: uuidFor('rec-d'), kind: 'delete',
        recordVersion: 1, status: 'pending', attemptCount: 0, createdAt: 400, lastAttemptAt: null,
        nextAttemptAt: null, lastError: null, envelope: null,
      },
    ])
    await putRows(db, 'tombstones', [{ vaultId: VAULT, recordId: uuidFor('rec-d'), recordVersion: 1, deletedAt: 400 }])
    db.close()

    const rows = await new IndexedDbVaultRepository(dbName).listOutboxEntries(VAULT)
    expect(rows.map((row) => [row.kind, row.state, row.deletedAtMs])).toEqual([
      ['upsert', 'pending', null],
      ['delete', 'pending', 400],
    ])
  })

  it('rolls back a failed upgrade: the database stays at version 2 with its outbox untouched', async () => {
    const dbName = uniqueDbName('v2-abort')
    // A V2 database without its records store cannot be upgraded safely, so the
    // upgrade must refuse and leave everything as it was.
    const db = await openRaw(dbName, 2, (created) => {
      created.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
      created.createObjectStore('syncOutbox', { keyPath: 'operationId' })
      created.createObjectStore('syncState', { keyPath: 'vaultId' })
      created.createObjectStore('conflictRecords', { keyPath: 'conflictId' })
      created.createObjectStore('tombstones', { keyPath: ['vaultId', 'recordId'] })
    })
    await putRows(db, 'syncOutbox', [v2Upsert(uuidFor('rec-1'), 1)])
    db.close()

    await expect(new IndexedDbVaultRepository(dbName).getOutboxOperations())
      .rejects.toThrow(/missing the records store/)

    const after = await openRaw(dbName, 2)
    expect(after.version).toBe(2)
    expect(after.objectStoreNames.contains('quarantinedOutbox')).toBe(false)
    const rows = await readAll(after, 'syncOutbox')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveProperty('status', 'pending')
    after.close()
  })
})

describe('blocked and blocking upgrades', () => {
  it('reports a blocked upgrade without touching data, then completes it once the other tab lets go', async () => {
    const dbName = uniqueDbName('blocked')
    // An older connection stands in for another tab that still holds V2 open.
    const holder = await openRaw(dbName, 2, createV2Stores)
    await putRows(holder, 'vaultMetadata', [{
      vaultId: VAULT, formatVersion: 1, kdfSalt: new Uint8Array([1]),
      kdfTier: 'desktop_moderate', wrappedVaultKey: new Uint8Array([2]), createdAt: 5,
    }])

    const blockedRepo = new IndexedDbVaultRepository(dbName)
    await expect(blockedRepo.getVaultMetadata(VAULT)).rejects.toBeInstanceOf(VaultUpgradeBlockedError)

    // Nothing was overwritten while the upgrade waited.
    expect(await readAll(holder, 'vaultMetadata')).toHaveLength(1)
    holder.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect((await repo.getVaultMetadata(VAULT))?.createdAt).toBe(5)
  })

  it('closes its own connection when it blocks a newer tab, so that tab can upgrade', async () => {
    const dbName = uniqueDbName('blocking')
    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getVaultMetadata(VAULT)).toBeNull()

    // A newer version request would wait forever if this repository kept its connection.
    const newer = await openRaw(dbName, 4)
    expect(newer.version).toBe(4)
    newer.close()
  })
})
