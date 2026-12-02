/// <reference types="node" />
// @vitest-environment node
//
// Milestones 6.6 and 6.7: the complete cross-device lifecycle against the REAL API and
// Postgres, using REAL VaultSession cryptography on two independent devices (own IndexedDB
// repository, own SyncCoordinator, own device_id, own cookie jar, own access token). Runs only
// when KEYNEST_E2E_BASE_URL is set. Synthetic accounts and data only; nothing is deleted.
// Server rate limits (login 10/min/IP, register 5/h/IP) apply, so this file keeps its logins
// and registrations to a minimum and should be run on its own against a freshly started API.
import { describe, expect, it } from 'vitest'
import { VaultLockedError, VaultSession, VaultUnlockError, type VaultMetadataRecord } from '@keynest/shared'
import { AuthClient } from '../../../api/authClient'
import { fetchVaultMetadata, listVaults, registerVault } from '../../../api/vaultsClient'
import { IndexedDbVaultRepository } from '../../../storage/indexedDbRepository'
import { resolveConflict } from '../../../storage/conflictResolution'
import { uniqueDbName } from '../../../storage/__tests__/rawIndexedDb'
import { SyncCoordinator, type LockManager } from '../../syncCoordinator'
import { createSyncTransport } from '../../syncTransport'

const BASE_URL = process.env.KEYNEST_E2E_BASE_URL

interface CookieJar { cookies: Map<string, string> }

function jarFetch(jar: CookieJar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers)
    if (jar.cookies.size > 0) headers.set('cookie', Array.from(jar.cookies, ([k, v]) => `${k}=${v}`).join('; '))
    const response = await fetch(new URL(String(input), BASE_URL), { ...init, headers })
    const raw = response.headers.get('set-cookie')
    if (raw) {
      const [pair, ...attributes] = raw.split(';')
      const at = pair.indexOf('=')
      if (at !== -1) {
        const name = pair.slice(0, at).trim()
        if (attributes.some((a) => a.trim().toLowerCase() === 'max-age=0')) jar.cookies.delete(name)
        else jar.cookies.set(name, pair.slice(at + 1).trim())
      }
    }
    return response
  }
}

function fakeLocks(): LockManager {
  const held = new Set<string>()
  return {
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

describe.skipIf(!BASE_URL)('cross-device lifecycle with real vault cryptography (live API)', () => {
  const clock = { t: Date.now() }
  const suffix = crypto.randomUUID().slice(0, 8)
  const email = `keynest-e2e-lifecycle-${suffix}@example.com`
  const otherEmail = `keynest-e2e-other-${suffix}@example.com`
  // Synthetic credentials generated for this run only; never a real user's.
  const accountPassword = `acct-${crypto.randomUUID()}`
  const masterPassword = `master-${crypto.randomUUID()}`

  function makeDevice(name: string, options: { maxPullPages?: number; pullLimit?: number } = {}, existing?: { authClient: AuthClient; deviceId: string }) {
    const dbName = uniqueDbName(`lifecycle-${name}`)
    const repo = new IndexedDbVaultRepository(dbName)
    const deviceId = existing?.deviceId ?? crypto.randomUUID()
    const authClient = existing?.authClient ?? new AuthClient({ fetchImpl: jarFetch({ cookies: new Map() }), deviceId })
    const coordinator = new SyncCoordinator({
      repository: repo,
      transport: createSyncTransport(authClient),
      locks: fakeLocks(),
      now: () => clock.t,
      random: () => 0.5,
      ...options,
    })
    return { dbName, repo, authClient, deviceId, coordinator }
  }
  const a = makeDevice('a')
  const b = makeDevice('b')
  let vaultId = ''
  let sessionA: VaultSession
  let sessionB: VaultSession
  const created: string[] = []

  /** Titles of all records visible to a session, sorted. */
  async function titles(session: VaultSession): Promise<string[]> {
    return (await session.listRecords()).map((r) => r.title).sort()
  }

  it('first device registers, creates and unlocks a vault, and registers it with the server (ciphertext metadata only)', async () => {
    await a.authClient.register({ email, password: accountPassword })
    await a.authClient.login({ email, password: accountPassword })
    sessionA = await VaultSession.create(masterPassword, { repository: a.repo })
    vaultId = sessionA.vaultId
    const metadata = (await a.repo.getVaultMetadata(vaultId)) as VaultMetadataRecord
    expect(await registerVault(a.authClient, metadata)).toEqual({ status: 'registered' })
    // Idempotent re-registration is not an error and not a second vault.
    expect(await registerVault(a.authClient, metadata)).toEqual({ status: 'already-registered' })
    expect(await listVaults(a.authClient)).toHaveLength(1)

    const first = await sessionA.addRecord({ title: 'Synthetic Bank', username: 'user-a', password: 'synthetic-pass-1' })
    created.push(first.id)
    await sessionA.addRecord({ title: 'Synthetic Mail', username: 'user-a', password: 'synthetic-pass-2' })
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 2, rejected: 0 })
  }, 60_000)

  it('server holds ciphertext only: the real pull response is non-empty and contains none of the plaintext fields', async () => {
    const page = await createSyncTransport(a.authClient).pullPage(vaultId, null, 50)
    expect(page.changes.length).toBeGreaterThanOrEqual(2)
    const serialized = JSON.stringify(page)
    for (const secret of ['synthetic-pass-1', 'synthetic-pass-2', 'Synthetic Bank', 'Synthetic Mail', masterPassword, accountPassword]) {
      expect(serialized).not.toContain(secret)
      expect(serialized).not.toContain(btoa(secret))
    }
  })

  it('second device authenticates, discovers the vault, and joins it without creating a second vault', async () => {
    await b.authClient.login({ email, password: accountPassword })
    const discovered = await listVaults(b.authClient)
    expect(discovered).toHaveLength(1)
    expect(discovered?.[0].vaultId).toBe(vaultId)

    // Nothing exists locally on B before joining; joining adopts metadata without any new key.
    expect(await b.repo.getVaultMetadata(vaultId)).toBeNull()
    const metadata = await fetchVaultMetadata(b.authClient, vaultId)
    expect(metadata).not.toBeNull()
    await b.repo.saveVaultMetadata(metadata as VaultMetadataRecord)

    // The account still has exactly one vault: joining created nothing server-side.
    expect(await listVaults(b.authClient)).toHaveLength(1)
  }, 60_000)

  it('wrong master password is rejected every time and leaves the joined vault locked and intact; the correct one unlocks', async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(VaultSession.unlock(vaultId, `wrong-${attempt}-${masterPassword}`, { repository: b.repo })).rejects.toBeInstanceOf(VaultUnlockError)
    }
    // Metadata untouched by the failed attempts.
    expect(await b.repo.getVaultMetadata(vaultId)).toEqual(await a.repo.getVaultMetadata(vaultId))
    sessionB = await VaultSession.unlock(vaultId, masterPassword, { repository: b.repo })
    expect(sessionB.isLocked()).toBe(false)
  }, 120_000)

  it('initial sync into the empty device is interrupted, resumes after a restart with a new coordinator, and produces exactly the right records', async () => {
    // Make the history longer than one page so the first run cannot finish.
    for (let i = 0; i < 3; i++) await sessionA.addRecord({ title: `Synthetic Extra ${i}`, password: `synthetic-extra-${i}` })
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 3 })

    // Same repository as device B; a later "restart" swaps only the coordinator.
    const coordinatorOne = new SyncCoordinator({
      repository: b.repo, transport: createSyncTransport(b.authClient), locks: fakeLocks(),
      now: () => clock.t, random: () => 0.5, pullLimit: 2, maxPullPages: 1,
    })
    const firstRun = await coordinatorOne.syncVault(vaultId)
    expect(firstRun).toMatchObject({ status: 'stopped', reason: 'pull-incomplete' })
    expect((await b.repo.listRecords(vaultId)).length).toBeLessThan(5)

    // "Restart": a brand-new coordinator over the same persisted repository resumes from the
    // stored cursor and finishes.
    const coordinatorTwo = new SyncCoordinator({
      repository: b.repo, transport: createSyncTransport(b.authClient), locks: fakeLocks(),
      now: () => clock.t, random: () => 0.5, pullLimit: 2,
    })
    expect(await coordinatorTwo.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    expect(await titles(sessionB)).toEqual(await titles(sessionA))
    expect(await titles(sessionB)).toHaveLength(5)
    // Every pulled record has native lineage and no operation is left queued or duplicated.
    for (const record of await b.repo.listRecords(vaultId)) {
      expect((await b.repo.getLineage(vaultId, record.id))?.state).toBe('native')
    }
    expect(await b.repo.getOutboxOperations()).toEqual([])
    // A further sync changes nothing (idempotent).
    const again = await b.coordinator.syncVault(vaultId)
    expect(again).toMatchObject({ status: 'completed', acknowledged: 0, rejected: 0 })
    expect(await titles(sessionB)).toHaveLength(5)
  }, 120_000)

  it('edits propagate in both directions and decrypt correctly on the receiving device', async () => {
    const target = (await sessionA.listRecords()).find((r) => r.title === 'Synthetic Mail')!
    await sessionA.updateRecord(target.id, { notes: 'edited-on-a' })
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await b.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    expect((await sessionB.getRecord(target.id)).notes).toBe('edited-on-a')

    await sessionB.updateRecord(target.id, { notes: 'edited-on-b' })
    expect(await b.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    expect((await sessionA.getRecord(target.id)).notes).toBe('edited-on-b')
    expect((await sessionA.getRecord(target.id)).version).toBe(3)
  }, 60_000)

  it('concurrent edits to one record produce one conflict, a locked vault cannot resolve it, and keep-both preserves both versions with a new record ID', async () => {
    const target = (await sessionA.listRecords()).find((r) => r.title === 'Synthetic Bank')!
    await sessionA.updateRecord(target.id, { notes: 'concurrent-a' })
    await sessionB.updateRecord(target.id, { notes: 'concurrent-b' })
    const [ra, rb] = await Promise.all([a.coordinator.syncVault(vaultId), b.coordinator.syncVault(vaultId)])
    expect(ra.status).toBe('completed')
    expect(rb.status).toBe('completed')

    const aConflicts = await a.repo.getConflictRecords()
    const bConflicts = await b.repo.getConflictRecords()
    expect(aConflicts.length === 0 || bConflicts.length === 0).toBe(true)
    const loserIsA = aConflicts.length > 0
    const loser = loserIsA ? a : b
    const winner = loserIsA ? b : a
    const loserSession = loserIsA ? sessionA : sessionB
    const push = (loserIsA ? aConflicts : bConflicts).filter((c) => c.source === 'push')
    expect(push).toHaveLength(1)
    const loserNotes = loserIsA ? 'concurrent-a' : 'concurrent-b'
    const winnerNotes = loserIsA ? 'concurrent-b' : 'concurrent-a'

    // The loser's own edit is intact while the conflict is open (no silent overwrite).
    expect((await loserSession.getRecord(target.id)).notes).toBe(loserNotes)

    // A locked vault can neither decrypt nor resolve.
    loserSession.lock()
    await expect(resolveConflict(loserSession, loser.repo, vaultId, push[0].conflictId, 'keep-both', clock.t)).rejects.toBeInstanceOf(VaultLockedError)
    expect(await loser.repo.getConflictRecords()).not.toEqual([])
    const relocked = await VaultSession.unlock(vaultId, masterPassword, { repository: loser.repo })
    if (loserIsA) sessionA = relocked
    else sessionB = relocked
    const active = loserIsA ? sessionA : sessionB

    const result = await resolveConflict(active, loser.repo, vaultId, push[0].conflictId, 'keep-both', clock.t)
    expect(result.status).toBe('resolved')
    const newId = (result as { newRecordId?: string }).newRecordId
    expect(newId).toBeDefined()
    expect(newId).not.toBe(target.id)

    // Converge both devices.
    await loser.coordinator.syncVault(vaultId)
    await winner.coordinator.syncVault(vaultId)
    await loser.coordinator.syncVault(vaultId)
    const winnerView = loserIsA ? sessionB : sessionA
    expect((await winnerView.getRecord(target.id)).notes).toBe(winnerNotes)
    expect((await winnerView.getRecord(newId as string)).notes).toBe(loserNotes)
    expect(await titles(sessionA)).toEqual(await titles(sessionB))
    // The duplicate is a distinct ciphertext (fresh nonce), not a byte copy of the original.
    const original = await a.repo.getRecord(vaultId, target.id)
    const duplicate = await a.repo.getRecord(vaultId, newId as string)
    expect(duplicate?.ciphertext).not.toEqual(original?.ciphertext)
  }, 120_000)

  it('a deletion propagates as a tombstone, stays deleted on both devices, and repeated sync is idempotent', async () => {
    const target = (await sessionA.listRecords()).find((r) => r.title === 'Synthetic Extra 0')!
    await sessionA.deleteRecord(target.id)
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await b.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    await expect(sessionB.getRecord(target.id)).rejects.toThrow()
    expect(await titles(sessionA)).toEqual(await titles(sessionB))
    for (let i = 0; i < 2; i++) {
      expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 0, rejected: 0 })
      expect(await b.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed', acknowledged: 0, rejected: 0 })
    }
    expect(await titles(sessionB)).not.toContain('Synthetic Extra 0')
    expect(await a.repo.getConflictRecords()).toEqual([])
    expect(await b.repo.getConflictRecords()).toEqual([])
  }, 60_000)

  it('another account can neither discover, read, join, sync, nor register over this vault', async () => {
    const other = makeDevice('other')
    await other.authClient.register({ email: otherEmail, password: accountPassword })
    await other.authClient.login({ email: otherEmail, password: accountPassword })

    expect(await listVaults(other.authClient)).toEqual([])
    expect(await fetchVaultMetadata(other.authClient, vaultId)).toBeNull()
    const metadata = (await a.repo.getVaultMetadata(vaultId)) as VaultMetadataRecord
    expect(await registerVault(other.authClient, metadata)).toEqual({ status: 'owned-elsewhere' })

    // Sync against someone else's vault never succeeds and never returns data.
    const result = await other.coordinator.syncVault(vaultId)
    expect(result.status).toBe('stopped')
    expect((result as { reason?: string }).reason).toBe('vault-unavailable')
    expect(await other.repo.listRecords(vaultId)).toEqual([])

    // The owner's data is untouched by those attempts.
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    expect(await titles(sessionA)).toHaveLength(5)
  }, 60_000)

  it('a device cannot sign in under another device identity belonging to a revoked state, and revocation blocks refresh and re-login while leaving other devices working', async () => {
    const revoke = await a.authClient.authorizedJsonWithStatus(`/api/v1/auth/devices/${b.deviceId}/revoke`, { method: 'POST' })
    expect(revoke.status).toBe(204)
    await expect(b.authClient.refresh()).rejects.toMatchObject({ status: 401 })
    await expect(b.authClient.login({ email, password: accountPassword })).rejects.toMatchObject({ status: 403 })
    // Device A is unaffected.
    expect(await a.coordinator.syncVault(vaultId)).toMatchObject({ status: 'completed' })
    // Data B already holds locally is explicitly NOT erased by revocation (documented limitation).
    expect((await b.repo.listRecords(vaultId)).length).toBeGreaterThan(0)
  }, 60_000)
})
