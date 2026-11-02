// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { deleteOperationId, upsertOperationId, type EncryptedRecordEnvelope } from '@keynest/shared'
import { IndexedDbVaultRepository } from '../indexedDbRepository'
import { OutboxHeadViolationError } from '../errors'
import { uniqueDbName, uuidFor } from './rawIndexedDb'

const VAULT = '0b6f0f2e-5c1a-4a3e-9f5b-2b1f4d6c7e8a'
const A = uuidFor('rec-a')
const B = uuidFor('rec-b')

function envelope(recordId: string, version: number): EncryptedRecordEnvelope {
  return { id: recordId, vaultId: VAULT, version, createdAt: 1, updatedAt: 1 + version, ciphertext: new Uint8Array(41).fill(version) }
}

function freshRepo(): IndexedDbVaultRepository {
  return new IndexedDbVaultRepository(uniqueDbName('head'))
}

/** Saves versions 1..count of a record through the CAS path, which enqueues each one. */
async function seedRecord(repo: IndexedDbVaultRepository, recordId: string, count: number): Promise<void> {
  for (let version = 1; version <= count; version++) {
    expect(await repo.saveRecordIfVersionMatches(envelope(recordId, version), version === 1 ? null : version - 1)).toBe(true)
  }
}

function up(recordId: string, version: number): string {
  return upsertOperationId(VAULT, recordId, version)
}

async function statesOf(repo: IndexedDbVaultRepository, recordId: string): Promise<string[]> {
  return (await repo.listOutboxEntries(VAULT)).filter((row) => row.recordId === recordId).map((row) => row.state)
}

describe('head-of-record enforcement in markInFlight', () => {
  it('refuses a later operation while its pending predecessor remains', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)

    await expect(repo.markInFlight(VAULT, [up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    expect(await statesOf(repo, A)).toEqual(['pending', 'pending'])
  })

  it('refuses a later operation while the predecessor is in flight', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)
    await repo.markInFlight(VAULT, [up(A, 1)])

    await expect(repo.markInFlight(VAULT, [up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    expect(await statesOf(repo, A)).toEqual(['inFlight', 'pending'])
  })

  it('refuses a later operation while the predecessor is held, rejected, or failed', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)
    await repo.markInFlight(VAULT, [up(A, 1)])
    await repo.applyPushOutcomes(VAULT, [{
      action: 'reject', operationId: up(A, 1), reason: 'conflict',
      remote: { recordVersion: 3, formatVersion: 1, createdAtMs: null, updatedAtMs: null, deletedAtMs: null, ciphertextB64: null },
    }], 1000)

    // The rejection held v2. Even a direct call that reaches markInFlight is refused by the head rule.
    await expect(repo.markInFlight(VAULT, [up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    expect(await statesOf(repo, A)).toEqual(['rejected', 'held'])
  })

  it('refuses a delete while the upsert at the same version is unresolved', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 1)
    expect(await repo.deleteRecord(VAULT, A, 1, 500)).toBe(true)

    await expect(repo.markInFlight(VAULT, [deleteOperationId(VAULT, A, 1)]))
      .rejects.toBeInstanceOf(OutboxHeadViolationError)
  })

  it('aborts a whole batch that names a later operation before its predecessor, leaving nothing in flight', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)

    await expect(repo.markInFlight(VAULT, [up(A, 2), up(A, 1)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    expect(await statesOf(repo, A)).toEqual(['pending', 'pending'])
  })

  it('does not let a batch sneak in two operations for the same record', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)

    // v1 is allowed on its own. Naming v2 in the same batch must still fail, and roll back v1.
    await expect(repo.markInFlight(VAULT, [up(A, 1), up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    expect(await statesOf(repo, A)).toEqual(['pending', 'pending'])
  })

  it('enforces the rule per record: a head on one record does not block another', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)
    await seedRecord(repo, B, 1)

    await repo.markInFlight(VAULT, [up(A, 1), up(B, 1)])
    expect(await statesOf(repo, A)).toEqual(['inFlight', 'pending'])
    expect(await statesOf(repo, B)).toEqual(['inFlight'])
    await expect(repo.markInFlight(VAULT, [up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
  })

  it('keeps the rule across retries: an interrupted head can be resent, its successor still cannot', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)
    await repo.markInFlight(VAULT, [up(A, 1)])
    expect(await repo.recoverInFlight(VAULT)).toBe(1)

    await expect(repo.markInFlight(VAULT, [up(A, 2)])).rejects.toBeInstanceOf(OutboxHeadViolationError)
    await repo.markInFlight(VAULT, [up(A, 1)])
    expect(await statesOf(repo, A)).toEqual(['inFlight', 'pending'])
  })

  it('allows the successor once the predecessor has been acknowledged and removed', async () => {
    const repo = freshRepo()
    await seedRecord(repo, A, 2)
    await repo.markInFlight(VAULT, [up(A, 1)])
    await repo.applyPushOutcomes(VAULT, [{ action: 'acknowledge', operationId: up(A, 1), recordVersion: 1, changeSeq: 1 }], 1000)

    await repo.markInFlight(VAULT, [up(A, 2)])
    expect(await statesOf(repo, A)).toEqual(['inFlight'])
  })
})
