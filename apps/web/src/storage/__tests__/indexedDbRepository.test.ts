// @vitest-environment node
//
// This repository talks only to IndexedDB (polyfilled via fake-indexeddb),
// never the DOM. Running it under jsdom would run this test file in a
// separate vm realm from the externalized idb/fake-indexeddb node_modules
// packages, so a round-tripped Uint8Array would come back as a different
// realm's Uint8Array and fail `toEqual`/`instanceof` despite being
// byte-identical — a jsdom/Vitest test-environment artifact, not a defect
// in the repository. The `node` environment avoids the dual-realm split.
import { describe, it, expect } from 'vitest'
import { IndexedDbVaultRepository } from '../indexedDbRepository'

// Each test uses a fresh, unique vaultId so tests don't interfere with each
// other inside the same shared fake-indexeddb instance.
let vaultCounter = 0
function uniqueVaultId(): string {
  vaultCounter += 1
  return `test-vault-${vaultCounter}`
}

describe('IndexedDbVaultRepository', () => {
  it('returns null for metadata and records that were never saved', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    expect(await repo.getVaultMetadata(vaultId)).toBeNull()
    expect(await repo.getRecord(vaultId, 'missing-record')).toBeNull()
    expect(await repo.listRecords(vaultId)).toEqual([])
  })

  it('round-trips vault metadata', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    const metadata = {
      vaultId,
      formatVersion: 1,
      kdfSalt: new Uint8Array([1, 2, 3]),
      kdfTier: 'desktop_moderate' as const,
      wrappedVaultKey: new Uint8Array([4, 5, 6]),
      createdAt: 1000,
    }
    await repo.saveVaultMetadata(metadata)
    expect(await repo.getVaultMetadata(vaultId)).toEqual(metadata)
  })

  it('round-trips, lists, and deletes records scoped per vault', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    const otherVaultId = uniqueVaultId()
    const envelope = {
      id: 'rec-1',
      vaultId,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      ciphertext: new Uint8Array([9, 9, 9]),
    }
    const otherEnvelope = { ...envelope, vaultId: otherVaultId, ciphertext: new Uint8Array([8, 8, 8]) }

    await repo.saveRecord(envelope)
    await repo.saveRecord(otherEnvelope)

    expect(await repo.getRecord(vaultId, 'rec-1')).toEqual(envelope)
    expect(await repo.listRecords(vaultId)).toEqual([envelope])

    expect(await repo.deleteRecord(vaultId, 'rec-1', 1, 2)).toBe(true)
    expect(await repo.getRecord(vaultId, 'rec-1')).toBeNull()
    expect(await repo.getRecord(otherVaultId, 'rec-1')).toEqual(otherEnvelope)
  })

  it('saveRecordIfVersionMatches writes only when the expected version matches', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    const envelopeV1 = {
      id: 'rec-1',
      vaultId,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      ciphertext: new Uint8Array([1]),
    }

    expect(await repo.saveRecordIfVersionMatches(envelopeV1, null)).toBe(true)
    expect(await repo.getRecord(vaultId, 'rec-1')).toEqual(envelopeV1)

    // A second "creation" attempt for the same id is rejected.
    expect(await repo.saveRecordIfVersionMatches(envelopeV1, null)).toBe(false)

    const envelopeV2 = { ...envelopeV1, version: 2, ciphertext: new Uint8Array([2]) }
    expect(await repo.saveRecordIfVersionMatches(envelopeV2, 99)).toBe(false)
    expect(await repo.getRecord(vaultId, 'rec-1')).toEqual(envelopeV1)

    expect(await repo.saveRecordIfVersionMatches(envelopeV2, 1)).toBe(true)
    expect(await repo.getRecord(vaultId, 'rec-1')).toEqual(envelopeV2)
  })

  it('upgrades an existing V1 database without changing vault metadata or records', async () => {
    const dbName = `keynest-v1-${Date.now()}-${Math.random()}`
    const v1 = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(dbName, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        db.createObjectStore('vaultMetadata', { keyPath: 'vaultId' })
        const records = db.createObjectStore('records', { keyPath: ['vaultId', 'id'] })
        records.createIndex('byVaultId', 'vaultId')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })

    const metadata = {
      vaultId: 'legacy-vault', formatVersion: 1,
      kdfSalt: new Uint8Array([1]), kdfTier: 'desktop_moderate' as const,
      wrappedVaultKey: new Uint8Array([2]), createdAt: 10,
    }
    const record = {
      id: 'legacy-record', vaultId: 'legacy-vault', version: 3,
      createdAt: 10, updatedAt: 20, ciphertext: new Uint8Array([3, 4]),
    }
    await new Promise<void>((resolve, reject) => {
      const tx = v1.transaction(['vaultMetadata', 'records'], 'readwrite')
      tx.objectStore('vaultMetadata').put(metadata)
      tx.objectStore('records').put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    v1.close()

    const repo = new IndexedDbVaultRepository(dbName)
    expect(await repo.getVaultMetadata('legacy-vault')).toEqual(metadata)
    expect(await repo.getRecord('legacy-vault', 'legacy-record')).toEqual(record)
    expect(await repo.listRecords('legacy-vault')).toEqual([record])
  })

  it('persists encrypted upsert and delete operations with stable operation IDs and no plaintext-key fields', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    const envelope = {
      id: 'sync-record', vaultId, version: 1,
      createdAt: 1, updatedAt: 2, ciphertext: new Uint8Array([9, 8, 7]),
    }

    expect(await repo.saveRecordIfVersionMatches(envelope, null)).toBe(true)
    expect(await repo.saveRecordIfVersionMatches(envelope, null)).toBe(false)

    const upsertOperations = await repo.getOutboxOperations()
    const first = upsertOperations.find((operation) => operation.operationId === `upsert:${vaultId}:sync-record:1`)
    expect(first).toBeDefined()
    expect(first?.operationId).toBe(`upsert:${vaultId}:sync-record:1`)
    expect(first?.state).toBe('pending')
    expect(first?.ciphertext).toEqual(envelope.ciphertext)
    expect(first).not.toHaveProperty('envelope')
    expect(first).not.toHaveProperty('plaintextPassword')
    expect(first).not.toHaveProperty('masterPassword')
    expect(first).not.toHaveProperty('vaultKey')
    expect(first).not.toHaveProperty('derivedKey')

    expect(await repo.deleteRecord(vaultId, 'sync-record', 1, 3)).toBe(true)
    const operations = await repo.getOutboxOperations()
    expect(operations.filter((operation) => operation.operationId === `delete:${vaultId}:sync-record:1`)).toHaveLength(1)
    expect((await repo.getTombstones(vaultId))[0]).toMatchObject({
      vaultId, recordId: 'sync-record', recordVersion: 1, deletedAt: 3,
    })
  })

  it('does not enqueue or alter data when a compare-and-swap precondition fails', async () => {
    const repo = new IndexedDbVaultRepository()
    const vaultId = uniqueVaultId()
    const original = {
      id: 'atomic-record', vaultId, version: 1,
      createdAt: 1, updatedAt: 1, ciphertext: new Uint8Array([1]),
    }
    await repo.saveRecord(original)
    const beforeCount = (await repo.getOutboxOperations()).length

    expect(await repo.saveRecordIfVersionMatches(
      { ...original, version: 2, ciphertext: new Uint8Array([2]) }, 99,
    )).toBe(false)
    expect(await repo.getRecord(vaultId, 'atomic-record')).toEqual(original)
    expect(await repo.getOutboxOperations()).toHaveLength(beforeCount)

    expect(await repo.deleteRecord(vaultId, 'atomic-record', 99, 4)).toBe(false)
    expect(await repo.getRecord(vaultId, 'atomic-record')).toEqual(original)
    expect((await repo.getTombstones(vaultId))).toEqual([])
  })

  it('serializes concurrent compare-and-swap writes from two separate connections (simulating two browser tabs) so exactly one wins', async () => {
    const vaultId = uniqueVaultId()
    // Two independent repository instances, each with its own IndexedDB
    // connection to the same underlying database — the same situation as
    // two tabs open on the same origin.
    const tabA = new IndexedDbVaultRepository()
    const tabB = new IndexedDbVaultRepository()

    const base = {
      id: 'rec-1',
      vaultId,
      version: 1,
      createdAt: 1,
      updatedAt: 1,
      ciphertext: new Uint8Array([0]),
    }
    await tabA.saveRecordIfVersionMatches(base, null)

    const envelopeFromA = { ...base, version: 2, ciphertext: new Uint8Array([1]) }
    const envelopeFromB = { ...base, version: 2, ciphertext: new Uint8Array([2]) }

    const [resultA, resultB] = await Promise.all([
      tabA.saveRecordIfVersionMatches(envelopeFromA, 1),
      tabB.saveRecordIfVersionMatches(envelopeFromB, 1),
    ])

    // Exactly one of the two concurrent writers must win.
    expect([resultA, resultB].filter(Boolean)).toHaveLength(1)

    const final = await tabA.getRecord(vaultId, 'rec-1')
    expect(final?.version).toBe(2)
    // The stored ciphertext must match whichever writer actually won, not
    // some corrupted mix of the two.
    const winningCiphertext = resultA ? envelopeFromA.ciphertext : envelopeFromB.ciphertext
    expect(final?.ciphertext).toEqual(winningCiphertext)
  })
})
