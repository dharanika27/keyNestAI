// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { deleteOperationId, upsertOperationId } from '@keynest/shared'
import { migrateLegacyOutbox, recordKey, type CurrentRecordState } from '../migrations/legacyOutbox'

const VAULT = 'vault-a'

function legacyUpsert(recordId: string, version: number, createdAt: number, overrides: Record<string, unknown> = {}) {
  return {
    operationId: upsertOperationId(VAULT, recordId, version),
    vaultId: VAULT,
    recordId,
    kind: 'upsert',
    recordVersion: version,
    status: 'pending',
    attemptCount: 0,
    createdAt: createdAt + 1,
    lastAttemptAt: null,
    nextAttemptAt: null,
    lastError: null,
    envelope: {
      id: recordId,
      vaultId: VAULT,
      version,
      createdAt,
      updatedAt: createdAt + 1,
      ciphertext: new Uint8Array(41).fill(version),
    },
    ...overrides,
  }
}

function legacyDelete(recordId: string, version: number, deletedAt: number) {
  return {
    operationId: deleteOperationId(VAULT, recordId, version),
    vaultId: VAULT,
    recordId,
    kind: 'delete',
    recordVersion: version,
    status: 'pending',
    attemptCount: 0,
    createdAt: deletedAt,
    lastAttemptAt: null,
    nextAttemptAt: null,
    lastError: null,
    envelope: null,
  }
}

function state(live: Record<string, number> = {}, tombstones: Record<string, number> = {}): CurrentRecordState {
  return {
    liveVersions: new Map(Object.entries(live).map(([id, version]) => [recordKey(VAULT, id), version])),
    tombstoneVersions: new Map(Object.entries(tombstones).map(([id, version]) => [recordKey(VAULT, id), version])),
  }
}

describe('migrateLegacyOutbox — consistent history', () => {
  it('converts a complete chain into pending V3 rows with ciphertext and timestamps', () => {
    const migration = migrateLegacyOutbox(
      [legacyUpsert('rec-1', 1, 100), legacyUpsert('rec-1', 2, 200)],
      state({ 'rec-1': 2 }),
    )

    expect(migration.quarantined).toEqual([])
    expect(migration.rows.map((row) => [row.recordVersion, row.state, row.enqueueSeq, row.reviewReason])).toEqual([
      [1, 'pending', 1, null],
      [2, 'pending', 2, null],
    ])
    expect(migration.rows[1]).toMatchObject({ createdAtMs: 200, updatedAtMs: 201, deletedAtMs: null })
    expect(migration.rows[1]?.ciphertext).toEqual(new Uint8Array(41).fill(2))
    expect(migration.rows[1]).not.toHaveProperty('envelope')
  })

  it('maps a delete to a pending delete row at the chain tail', () => {
    const migration = migrateLegacyOutbox(
      [legacyUpsert('rec-1', 1, 100), legacyDelete('rec-1', 1, 300)],
      state({}, { 'rec-1': 1 }),
    )

    const deletion = migration.rows.find((row) => row.kind === 'delete')
    expect(deletion).toMatchObject({ state: 'pending', deletedAtMs: 300, ciphertext: null, enqueueSeq: 2 })
  })

  it('orders records by earliest creation and versions within a record, regardless of input order', () => {
    const rows = [
      legacyUpsert('rec-b', 1, 50),
      legacyUpsert('rec-a', 2, 120),
      legacyUpsert('rec-a', 1, 100),
      legacyUpsert('rec-b', 2, 60),
    ]
    const current = state({ 'rec-a': 2, 'rec-b': 2 })

    const forward = migrateLegacyOutbox(rows, current).rows.map((row) => row.operationId)
    const reversed = migrateLegacyOutbox([...rows].reverse(), current).rows.map((row) => row.operationId)

    expect(forward).toEqual(reversed)
    expect(forward).toEqual([
      upsertOperationId(VAULT, 'rec-b', 1),
      upsertOperationId(VAULT, 'rec-b', 2),
      upsertOperationId(VAULT, 'rec-a', 1),
      upsertOperationId(VAULT, 'rec-a', 2),
    ])
  })
})

describe('migrateLegacyOutbox — inconsistent history is held, not guessed', () => {
  it('holds a chain that has no version 1 (for example a record created before the outbox existed)', () => {
    const migration = migrateLegacyOutbox([legacyUpsert('rec-1', 2, 200)], state({ 'rec-1': 2 }))

    expect(migration.rows).toHaveLength(1)
    expect(migration.rows[0]).toMatchObject({ state: 'held', reviewReason: 'upsert-chain-gap' })
  })

  it('holds a chain whose final version does not match the live local record', () => {
    const migration = migrateLegacyOutbox([legacyUpsert('rec-1', 1, 100)], state({ 'rec-1': 3 }))

    expect(migration.rows[0]).toMatchObject({ state: 'held', reviewReason: 'record-version-mismatch' })
  })

  it('holds upserts whose record is missing locally and has no delete', () => {
    const migration = migrateLegacyOutbox([legacyUpsert('rec-1', 1, 100)], state())

    expect(migration.rows[0]).toMatchObject({ state: 'held', reviewReason: 'missing-local-record' })
  })

  it('holds a delete when the record is still live, or the tombstone disagrees', () => {
    const live = migrateLegacyOutbox(
      [legacyUpsert('rec-1', 1, 100), legacyDelete('rec-1', 1, 300)],
      state({ 'rec-1': 1 }),
    )
    expect(live.rows.every((row) => row.state === 'held')).toBe(true)
    expect(live.rows[0]?.reviewReason).toBe('record-live-after-delete')

    const tombstone = migrateLegacyOutbox(
      [legacyUpsert('rec-1', 1, 100), legacyDelete('rec-1', 1, 300)],
      state({}, { 'rec-1': 2 }),
    )
    expect(tombstone.rows[0]?.reviewReason).toBe('tombstone-mismatch')
  })

  it('holds the whole record chain when any one operation is inconsistent', () => {
    const migration = migrateLegacyOutbox(
      [legacyUpsert('rec-1', 1, 100), legacyUpsert('rec-1', 3, 300)],
      state({ 'rec-1': 3 }),
    )

    expect(migration.rows.map((row) => row.state)).toEqual(['held', 'held'])
  })
})

describe('migrateLegacyOutbox — malformed rows are quarantined, never dropped', () => {
  it('reports malformed rows by index and keeps well-formed rows', () => {
    const migration = migrateLegacyOutbox(
      [
        legacyUpsert('rec-1', 1, 100),
        'not-an-object',
        legacyUpsert('rec-1', 1, 100, { operationId: 'upsert:wrong:id:1' }),
        legacyUpsert('rec-2', 1, 100, { envelope: { ...legacyUpsert('rec-2', 1, 100).envelope, id: 'other' } }),
        legacyUpsert('rec-3', 1, 100, { envelope: { ...legacyUpsert('rec-3', 1, 100).envelope, ciphertext: [1, 2] } }),
        legacyDelete('rec-4', 1, 100),
      ],
      state({ 'rec-1': 1 }),
    )

    expect(migration.quarantined).toEqual([
      { index: 1, reason: 'not-an-object' },
      { index: 2, reason: 'operation-id-mismatch' },
      { index: 3, reason: 'invalid-envelope' },
      { index: 4, reason: 'invalid-envelope' },
    ])
    // rec-4 sorts first: its delete is stamped at 100, while rec-1's upsert is stamped at 101.
    expect(migration.rows.map((row) => row.recordId)).toEqual(['rec-4', 'rec-1'])
  })

  it('rejects an unknown kind, status, or version', () => {
    const base = legacyUpsert('rec-1', 1, 100)
    const migration = migrateLegacyOutbox(
      [
        { ...base, kind: 'merge' },
        { ...base, status: 'inFlight' },
        { ...base, recordVersion: 0 },
        { ...base, attemptCount: -1 },
      ],
      state({ 'rec-1': 1 }),
    )

    expect(migration.rows).toEqual([])
    expect(migration.quarantined.map((item) => item.reason)).toEqual([
      'invalid-kind',
      'invalid-status',
      'invalid-version',
      'invalid-attempt-count',
    ])
  })
})
