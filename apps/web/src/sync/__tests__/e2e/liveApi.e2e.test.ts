/// <reference types="node" />
// @vitest-environment node
//
// Real HTTP end-to-end sync test. It runs only when KEYNEST_E2E_BASE_URL is set, so the
// normal offline suite never touches a server. Isolation:
// - It uses one dedicated synthetic account (keynest-e2e-sync@example.com by default, or the
//   address and password in KEYNEST_E2E_EMAIL and KEYNEST_E2E_PASSWORD). It never uses a real
//   user account or credentials.
// - Every test creates its own vault with a fresh UUID, and each device uses its own
//   IndexedDB database name. Nothing is deleted. The API exposes no vault deletion, so the
//   rows remain on the target database, as the existing API integration tests leave theirs.
import { describe, expect, it } from 'vitest'
import {
  encodeBase64,
  upsertOperationId,
  type EncryptedRecordEnvelope,
  type SyncWirePushRequest,
} from '@keynest/shared'
import { ApiError, AuthClient } from '../../../api/authClient'
import { IndexedDbVaultRepository } from '../../../storage/indexedDbRepository'
import { openRaw, putRows, uniqueDbName } from '../../../storage/__tests__/rawIndexedDb'
import { SyncCoordinator, type LockManager } from '../../syncCoordinator'
import { createSyncTransport, type SyncTransport } from '../../syncTransport'

const BASE_URL = process.env.KEYNEST_E2E_BASE_URL

/** Faults injected on the next push request. The request is real; only the response is altered. */
type PushFault = 'drop-response' | 'http-503' | 'fail-before-send'

function liveFetch(faults: PushFault[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input), BASE_URL)
    const fault = url.pathname.endsWith('/sync/push') ? faults.shift() : undefined
    if (fault === 'fail-before-send') {
      // The request never leaves the client.
      throw new TypeError('offline before the request was sent')
    }
    if (fault === 'http-503') {
      return new Response(JSON.stringify({ detail: 'busy' }), { status: 503, headers: { 'content-type': 'application/json' } })
    }
    const response = await fetch(url, init)
    if (fault === 'drop-response') {
      // The server has applied the request; the client never learns the outcome.
      await response.arrayBuffer()
      throw new TypeError('connection reset after the server applied the request')
    }
    return response
  }
}

/** Forwards every call and records the cursors used for pull, to check pagination. */
function recording(transport: SyncTransport, pullCursors: (string | null)[], pushRequests: SyncWirePushRequest[]): SyncTransport {
  return {
    push: async (vault, request) => {
      pushRequests.push(request)
      return transport.push(vault, request)
    },
    pullPage: async (vault, cursor, limit) => {
      pullCursors.push(cursor)
      return transport.pullPage(vault, cursor, limit)
    },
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

function envelope(vaultId: string, recordId: string, version: number, fill: number = version): EncryptedRecordEnvelope {
  return {
    id: recordId,
    vaultId,
    version,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000 + version,
    ciphertext: new Uint8Array(41).fill(fill),
  }
}

/** A minimal per-device cookie store. Node's built-in fetch, unlike a browser, keeps no
 * cookie jar between separate calls — a refresh-token cookie set on login would otherwise
 * never be sent back on a later refresh. This replays exactly what a browser does. */
interface CookieJar {
  cookies: Map<string, string>
}

function newCookieJar(): CookieJar {
  return { cookies: new Map() }
}

function captureSetCookie(jar: CookieJar, response: Response): void {
  const raw = response.headers.get('set-cookie')
  if (!raw) return
  const [pair, ...attributes] = raw.split(';')
  const separator = pair.indexOf('=')
  if (separator === -1) return
  const name = pair.slice(0, separator).trim()
  const value = pair.slice(separator + 1).trim()
  const cleared = attributes.some((attribute) => attribute.trim().toLowerCase() === 'max-age=0')
  if (cleared) jar.cookies.delete(name)
  else jar.cookies.set(name, value)
}

function cookieHeader(jar: CookieJar): string | null {
  if (jar.cookies.size === 0) return null
  return Array.from(jar.cookies, ([name, value]) => `${name}=${value}`).join('; ')
}

/** Wraps `base` so cookies set by the server are captured per-jar and replayed on later
 * requests through the same jar — scoped to one simulated device, never shared with another,
 * so two devices signed into the same account never see each other's refresh cookie. */
function cookieAwareFetch(jar: CookieJar, base: typeof fetch): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers)
    const existing = cookieHeader(jar)
    if (existing) headers.set('cookie', existing)
    const response = await base(input, { ...init, headers })
    captureSetCookie(jar, response)
    return response
  }
}

describe.skipIf(!BASE_URL)('sync against a live API (KEYNEST_E2E_BASE_URL)', () => {
  const faults: PushFault[] = []
  const authClient = new AuthClient({ fetchImpl: liveFetch(faults) })
  const clock = { t: Date.now() }

  // One dedicated synthetic account. Registration is rate limited to 5 per hour per IP, so
  // the account is created only if it does not exist, and sign-in happens once per process.
  const email = process.env.KEYNEST_E2E_EMAIL ?? 'keynest-e2e-sync@example.com'
  const password = process.env.KEYNEST_E2E_PASSWORD ?? 'synthetic-e2e-sync-password-123'
  let signedIn: Promise<void> | null = null

  function signIn(): Promise<void> {
    signedIn ??= (async () => {
      try {
        await authClient.login({ email, password })
      } catch (error: unknown) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error
        await authClient.register({ email, password })
        await authClient.login({ email, password })
      }
    })()
    return signedIn
  }

  async function createVault(): Promise<string> {
    const vaultId = crypto.randomUUID()
    const { status } = await authClient.authorizedJsonWithStatus('/api/v1/vaults', {
      method: 'POST',
      body: JSON.stringify({
        id: vaultId,
        format_version: 1,
        kdf_salt_b64: encodeBase64(new Uint8Array(16).fill(3)),
        kdf_tier: 'desktop_moderate',
        wrapped_vault_key_b64: encodeBase64(new Uint8Array(73).fill(4)),
        created_at_ms: clock.t,
      }),
    })
    expect(status).toBe(201)
    return vaultId
  }

  function device(name: string, transport: SyncTransport, pullLimit?: number) {
    const repo = new IndexedDbVaultRepository(uniqueDbName(`e2e-${name}`))
    const coordinator = new SyncCoordinator({
      repository: repo,
      transport,
      locks: fakeLocks(),
      now: () => clock.t,
      random: () => 0.5,
      ...(pullLimit === undefined ? {} : { pullLimit }),
    })
    return { repo, coordinator }
  }

  async function seed(repo: IndexedDbVaultRepository, vaultId: string, recordId: string, version: number): Promise<void> {
    await repo.saveRecordIfVersionMatches(envelope(vaultId, recordId, version), null)
  }

  /**
   * A simulated device with a genuinely independent authenticated session: its own
   * device_id, its own cookie jar (so its own refresh-token cookie, once Milestone 6.1's
   * device tracking is involved), and its own access token in memory — not shared with any
   * other `fullDevice()`, even when both sign in to the same account. This is the harness
   * Milestone 6.5 asked for (two independent repositories, two independent coordinators, two
   * independent sessions, one shared backend), distinct from the simpler `device()` helper
   * above (used by the pre-existing tests, which share one `authClient` across "devices").
   */
  /**
   * `fullDevice()` optionally accepts an already-authenticated `{ authClient, deviceId }` —
   * used so several scenarios can share one real login instead of each triggering its own.
   * `/auth/login` is rate-limited to 10/minute/IP, and every scenario in this file runs
   * against the same loopback address in well under a minute, so a fresh login per device
   * per scenario (12 logins across 6 scenarios) reliably exceeds that limit — not a bug in
   * the sync logic, just an artifact of many e2e tests running back-to-back. A shared device
   * identity is safe to reuse across scenarios *except* one that revokes it (scenario 8,
   * which deliberately keeps its own dedicated, never-reused identities instead).
   */
  function fullDevice(
    name: string,
    faults: PushFault[] = [],
    pullLimit?: number,
    existing?: { authClient: AuthClient; deviceId: string },
  ) {
    const dbName = uniqueDbName(`e2e-${name}`)
    const repo = new IndexedDbVaultRepository(dbName)
    const deviceId = existing?.deviceId ?? crypto.randomUUID()
    const deviceAuthClient = existing?.authClient ?? new AuthClient({
      fetchImpl: cookieAwareFetch(newCookieJar(), liveFetch(faults)),
      deviceId,
    })
    const transport = createSyncTransport(deviceAuthClient)
    const coordinator = new SyncCoordinator({
      repository: repo,
      transport,
      locks: fakeLocks(),
      now: () => clock.t,
      random: () => 0.5,
      ...(pullLimit === undefined ? {} : { pullLimit }),
    })
    return { dbName, repo, coordinator, authClient: deviceAuthClient, deviceId }
  }

  /** Logs a `fullDevice()` into the shared synthetic account. Assumes the account already
   * exists (call the top-level `signIn()` first) — unlike that function, this never falls
   * back to registration, so it fails loudly if the account is somehow missing instead of
   * silently creating a differently-configured one. */
  async function signInDevice(client: AuthClient): Promise<void> {
    await client.login({ email, password })
  }

  // Two shared, pre-authenticated device identities (own device_id, own cookie jar, own
  // fault-injection queue each), reused by every scenario below except scenario 8 — see the
  // rate-limit note on fullDevice() above. Logged in exactly once per test run.
  const sharedFaultsA: PushFault[] = []
  const sharedFaultsB: PushFault[] = []
  const sharedDeviceIdA = crypto.randomUUID()
  const sharedDeviceIdB = crypto.randomUUID()
  const sharedAuthClientA = new AuthClient({ fetchImpl: cookieAwareFetch(newCookieJar(), liveFetch(sharedFaultsA)), deviceId: sharedDeviceIdA })
  const sharedAuthClientB = new AuthClient({ fetchImpl: cookieAwareFetch(newCookieJar(), liveFetch(sharedFaultsB)), deviceId: sharedDeviceIdB })
  let sharedDevicesSignedIn: Promise<void> | null = null

  function signInSharedDevices(): Promise<void> {
    sharedDevicesSignedIn ??= (async () => {
      await signInDevice(sharedAuthClientA)
      await signInDevice(sharedAuthClientB)
    })()
    return sharedDevicesSignedIn
  }

  /** A fresh repository/coordinator pair bound to the shared device-A identity. */
  function sharedDeviceA(name: string, pullLimit?: number) {
    return fullDevice(name, sharedFaultsA, pullLimit, { authClient: sharedAuthClientA, deviceId: sharedDeviceIdA })
  }

  /** A fresh repository/coordinator pair bound to the shared device-B identity. */
  function sharedDeviceB(name: string, pullLimit?: number) {
    return fullDevice(name, sharedFaultsB, pullLimit, { authClient: sharedAuthClientB, deviceId: sharedDeviceIdB })
  }

  /** Forces a record's lineage to `state` directly, the same shortcut used throughout the
   * offline storage test suite, to reach a specific publication-lineage state (e.g.
   * `unverified`, simulating pre-sync-era local-only data) without a full verification pass
   * first having to run against the live server. */
  async function forceLineageState(dbName: string, vaultId: string, recordId: string, state: string): Promise<void> {
    const db = await openRaw(dbName)
    const existing = await new Promise<unknown>((resolve, reject) => {
      const request = db.transaction('recordLineage', 'readonly').objectStore('recordLineage').get([vaultId, recordId])
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await putRows(db, 'recordLineage', [{ ...(existing as Record<string, unknown>), state }])
    db.close()
  }

  it('signs in, pushes, acknowledges, and a second device pulls the same ciphertext', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const first = device('push', transport)
    const second = device('pull', transport)

    await seed(first.repo, vault, recordId, 1)
    expect(await first.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 0 })
    expect(await first.repo.getOutboxOperations()).toEqual([])

    expect(await second.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect((await second.repo.getRecord(vault, recordId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('handles a partial 409: a colliding create is rejected while a new record in the same batch is applied', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const colliding = crypto.randomUUID()
    const fresh = crypto.randomUUID()
    const owner = device('owner', transport)
    const late = device('late', transport)

    await seed(owner.repo, vault, colliding, 1)
    expect(await owner.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // The late device created the same record ID independently with different content, so the
    // server's fingerprint differs and it must treat the create as a conflict. It also has a new record.
    await late.repo.saveRecordIfVersionMatches({ ...envelope(vault, colliding, 1), ciphertext: new Uint8Array(41).fill(2) }, null)
    await seed(late.repo, vault, fresh, 1)
    const result = await late.coordinator.syncVault(vault)

    expect(result).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 1 })
    const outbox = await late.repo.getOutboxOperations()
    expect(outbox.map((row) => [row.recordId, row.state])).toEqual([[colliding, 'rejected']])
    const pushConflict = (await late.repo.getConflictRecords()).find((conflict) => conflict.source === 'push')
    expect(pushConflict).toMatchObject({ recordId: colliding, remoteVersion: 1, status: 'unresolved' })
    expect(pushConflict?.localCiphertext).toEqual(new Uint8Array(41).fill(2))
    expect(pushConflict?.remoteCiphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('pages through pulls with advancing cursors until the stream ends', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const writer = device('writer', transport)
    const records = Array.from({ length: 5 }, () => crypto.randomUUID())
    for (const recordId of records) await seed(writer.repo, vault, recordId, 1)
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 5 })

    const cursors: (string | null)[] = []
    const reader = device('reader', recording(transport, cursors, []), 2)
    const result = await reader.coordinator.syncVault(vault)

    expect(result).toMatchObject({ status: 'completed', pulled: 5 })
    // Pages of 2, 2, and 1: three requests, starting from no cursor, with each cursor new.
    expect(cursors).toHaveLength(3)
    expect(cursors[0]).toBeNull()
    expect(new Set(cursors).size).toBe(3)
    expect((await reader.repo.getSyncCheckpoint(vault))?.lastChangeSeq).toBe(5)
    expect(await Promise.all(records.map((id) => reader.repo.getRecord(vault, id)))).toHaveLength(5)
  })

  it('resends after a lost response with the same operation ID, and the server applies it once', async () => {
    await signIn()
    const pushes: SyncWirePushRequest[] = []
    const transport = recording(createSyncTransport(authClient), [], pushes)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('lost', transport)
    const reader = device('lost-reader', createSyncTransport(authClient))

    await seed(writer.repo, vault, recordId, 1)
    faults.push('drop-response')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'network' })
    expect((await writer.repo.getOutboxOperations())[0]).toMatchObject({ state: 'pending', lastError: 'network' })

    // The next cycle pulls before it pushes. The server's echo of our dropped operation is
    // a confirmation (same identity, version, kind, and content), so it is acknowledged
    // without a resend and without a spurious conflict.
    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1, acknowledged: 0 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
    expect(await writer.repo.getConflictRecords()).toEqual([])

    const operationId = upsertOperationId(vault, recordId, 1)
    expect(pushes.map((request) => request.operations.map((op) => op.operation_id))).toEqual([[operationId]])
    expect(await reader.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
  })

  it('resends after a request that never reached the server, and the server applies it', async () => {
    await signIn()
    const pushes: SyncWirePushRequest[] = []
    const transport = recording(createSyncTransport(authClient), [], pushes)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('unsent', transport)

    await seed(writer.repo, vault, recordId, 1)
    faults.push('fail-before-send')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'network' })

    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
    const operationId = upsertOperationId(vault, recordId, 1)
    expect(pushes.map((request) => request.operations.map((op) => op.operation_id))).toEqual([[operationId], [operationId]])
  })

  it('retries a 503 with backoff, then the server applies the batch once', async () => {
    await signIn()
    const transport = createSyncTransport(authClient)
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const writer = device('busy', transport)

    await seed(writer.repo, vault, recordId, 1)
    faults.push('http-503')
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'server-error' })
    clock.t += 60_000
    expect(await writer.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await writer.repo.getOutboxOperations()).toEqual([])
  })

  // Milestone 6.5 — steady-state two-device sync. Every test below uses fullDevice(), not
  // device(): two independent IndexedDB repositories, two independent SyncCoordinator
  // instances, and two independent authenticated sessions (own device_id, own cookie jar,
  // own access token), against the one shared live backend — not the simpler shared-session
  // harness the tests above use.

  it('scenario 1: device A creates a record and device B receives it, as two independently authenticated devices', async () => {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const deviceA = sharedDeviceA('6.5-create-a')
    const deviceB = sharedDeviceB('6.5-create-b')
    expect(deviceA.deviceId).not.toBe(deviceB.deviceId)

    await seed(deviceA.repo, vault, recordId, 1)
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1, rejected: 0 })

    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect((await deviceB.repo.getRecord(vault, recordId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))
    expect((await deviceB.repo.getLineage(vault, recordId))?.state).toBe('native')

    // Both device identities are genuinely distinct and independently tracked server-side.
    const listing = await deviceA.authClient.authorizedJsonWithStatus<{ device_id: string }[]>(
      '/api/v1/auth/devices',
      { method: 'GET' },
    )
    const listedIds = (listing.data ?? []).map((row) => row.device_id)
    expect(listedIds).toContain(deviceA.deviceId)
    expect(listedIds).toContain(deviceB.deviceId)
  })

  it('scenario 2: device B edits a record device A created, and device A receives the update', async () => {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const deviceA = sharedDeviceA('6.5-edit-a')
    const deviceB = sharedDeviceB('6.5-edit-b')

    await seed(deviceA.repo, vault, recordId, 1)
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })

    // Device B edits the record it just received, and pushes the edit.
    await deviceB.repo.saveRecordIfVersionMatches(envelope(vault, recordId, 2), 1)
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // Device A's own next sync receives the edit, keyed on its own independent cursor — it
    // had never actually pulled its own earlier create (only pushed it), so this page also
    // re-delivers that one (now a no-op "already current" skip) alongside device B's real
    // edit: pulled counts changes received in the page, not changes actually applied.
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 2 })
    const updated = await deviceA.repo.getRecord(vault, recordId)
    expect(updated?.version).toBe(2)
    expect(updated?.ciphertext).toEqual(new Uint8Array(41).fill(2))
  })

  it('scenario 5: device A has an unverified local-only candidate while device B independently synchronizes an unrelated record', async () => {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const candidateId = crypto.randomUUID()
    const otherId = crypto.randomUUID()
    const deviceA = sharedDeviceA('6.5-candidate-a')
    const deviceB = sharedDeviceB('6.5-candidate-b')

    // Simulates pre-existing, never-synced local data on device A — it has never been
    // pushed, so nothing else can possibly know about it yet.
    await deviceA.repo.saveRecord(envelope(vault, candidateId, 1))
    await forceLineageState(deviceA.dbName, vault, candidateId, 'unverified')

    await seed(deviceB.repo, vault, otherId, 1)
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })

    // Device A's own sync pulls device B's unrelated record without touching its candidate.
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect(await deviceA.repo.getRecord(vault, otherId)).not.toBeNull()
    expect((await deviceA.repo.getLineage(vault, candidateId))?.state).toBe('unverified')
    expect((await deviceA.repo.getRecord(vault, candidateId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))

    // The candidate was never pushed, so it is invisible everywhere else, including to the
    // very device that just synced the unrelated record from the same vault.
    expect(await deviceB.repo.getRecord(vault, candidateId)).toBeNull()
  })

  it('scenario 6: publication on device A is interleaved with ordinary synchronization on device B', async () => {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const legacyId = crypto.randomUUID()
    const deviceA = sharedDeviceA('6.5-publish-a')
    const deviceB = sharedDeviceB('6.5-publish-b')

    await deviceA.repo.saveRecord(envelope(vault, legacyId, 1))
    await forceLineageState(deviceA.dbName, vault, legacyId, 'unverified')

    // Before device A publishes anything, device B's sync of this brand-new vault sees nothing.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 0 })
    expect(await deviceB.repo.getRecord(vault, legacyId)).toBeNull()

    // Device A runs a real verification pass against the live server. Nothing has been
    // pushed to this vault yet, so it completes in one page and grants candidate status.
    const started = await deviceA.coordinator.startVerification(vault)
    expect(started).not.toBeNull()
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'verification', outcome: 'complete' })
    expect((await deviceA.repo.getLineage(vault, legacyId))?.state).toBe('candidate')

    const snapshot = await deviceA.repo.buildPublicationSnapshot(vault, [legacyId])
    const confirmed = await deviceA.coordinator.confirmPublication(vault, snapshot)
    expect(confirmed).toMatchObject({ status: 'confirmed' })
    expect((await deviceA.repo.getLineage(vault, legacyId))?.state).toBe('publishing')

    // Confirmation only marks it for publishing locally — it still has to actually be sent.
    // Interleaved here: device B's sync, run in between, still sees nothing yet.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 0 })
    expect(await deviceB.repo.getRecord(vault, legacyId)).toBeNull()

    // Device A's own next cycle actually sends the publishing record.
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect((await deviceA.repo.getLineage(vault, legacyId))?.state).toBe('published')

    // Now, and only now, device B's sync correctly picks it up.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect((await deviceB.repo.getRecord(vault, legacyId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('scenario 7: a network interruption on device A recovers, and device B still converges to the correct final state', async () => {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const deviceA = sharedDeviceA('6.5-interrupt-a')
    const deviceB = sharedDeviceB('6.5-interrupt-b')

    await seed(deviceA.repo, vault, recordId, 1)
    // 'fail-before-send': the request never actually leaves the client, so the server
    // genuinely has not seen it yet — unlike 'drop-response' (server applies it, only the
    // client's view of the outcome is lost), which device B would already be able to pull
    // regardless of whether device A ever learns its own push succeeded.
    sharedFaultsA.push('fail-before-send')
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'stopped', reason: 'network' })
    expect((await deviceA.repo.getOutboxOperations())[0]).toMatchObject({ state: 'pending' })

    // Device B, meanwhile, is entirely unaffected — its own session and cursor are
    // independent, and the server genuinely has nothing yet to give it.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 0 })

    // Device A recovers on its next cycle: the unsent operation is simply resent, under the
    // same stable operation ID, and the server applies it for the first time.
    clock.t += 60_000
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await deviceA.repo.getOutboxOperations()).toEqual([])

    // Device B's own later sync now converges on the same record, exactly once.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', pulled: 1 })
    expect((await deviceB.repo.getRecord(vault, recordId))?.ciphertext).toEqual(new Uint8Array(41).fill(1))
  })

  it('scenario 8: revoking a device blocks its next refresh and re-login, while its already-issued access token keeps working until it naturally expires (documented limitation)', async () => {
    await signIn()
    const vault = await createVault()
    const deviceA = fullDevice('6.5-revoke-a')
    const deviceB = fullDevice('6.5-revoke-b')
    await signInDevice(deviceA.authClient)
    await signInDevice(deviceB.authClient)

    // Device B — a different, still-good device on the same account — revokes device A.
    const revoke = await deviceB.authClient.authorizedJsonWithStatus(
      `/api/v1/auth/devices/${deviceA.deviceId}/revoke`,
      { method: 'POST' },
    )
    expect(revoke.status).toBe(204)

    // Device A's already-issued access token still works, including for an actual sync
    // cycle — a stateless JWT cannot be retroactively invalidated. This is not a bug; it is
    // the same limitation Milestone 6.1's own tests already proved and documented, verified
    // again here specifically at the sync layer rather than a generic protected route.
    expect(await deviceA.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })

    // But device A can no longer obtain a new access token...
    await expect(deviceA.authClient.refresh()).rejects.toMatchObject({ status: 401 })
    // ...nor sign in again under the same, now-revoked device identity.
    await expect(deviceA.authClient.login({ email, password })).rejects.toMatchObject({ status: 403 })

    // Device B itself is completely unaffected throughout.
    expect(await deviceB.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
  })

  // ---- Milestone 6.5 closure: genuinely concurrent two-device races against the real API ----
  // Both devices sync the same starting state, each makes a conflicting local change, then both
  // call syncVault at the same instant (Promise.all). The real server's compare-and-swap picks
  // the winner; which device that is may vary between runs, so assertions are written in terms
  // of "winner" and "loser", and each race is repeated to check stability.

  type Dev = ReturnType<typeof sharedDeviceA>
  type Strategy = 'keep-local' | 'keep-remote' | 'keep-both'

  async function startingState(tag: string): Promise<{ vault: string; recordId: string; a: Dev; b: Dev }> {
    await signIn()
    await signInSharedDevices()
    const vault = await createVault()
    const recordId = crypto.randomUUID()
    const a = sharedDeviceA(`6.5-race-${tag}-a`)
    const b = sharedDeviceB(`6.5-race-${tag}-b`)
    await seed(a.repo, vault, recordId, 1)
    expect(await a.coordinator.syncVault(vault)).toMatchObject({ status: 'completed', acknowledged: 1 })
    expect(await b.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
    expect((await b.repo.getRecord(vault, recordId))?.version).toBe(1)
    return { vault, recordId, a, b }
  }

  type ConflictRow = Awaited<ReturnType<Dev['repo']['getConflictRecords']>>[number]
  /** The device that lost the race is the only one holding conflicts. On the real server the
   * loser can hold TWO for one record: a pull-sourced one (the winner's change arrived while
   * its own edit was pending) and the push-sourced rejection of that edit. */
  function pickLoser(a: Dev, b: Dev, aConflicts: ConflictRow[], bConflicts: ConflictRow[]) {
    expect(aConflicts.length === 0 || bConflicts.length === 0).toBe(true)
    const loser = aConflicts.length > 0 ? a : b
    const winner = loser === a ? b : a
    const conflicts = loser === a ? aConflicts : bConflicts
    const push = conflicts.filter((c) => c.source === 'push')
    expect(push).toHaveLength(1)
    return { loser, winner, conflicts, pushConflict: push[0] }
  }

  async function race(vault: string, a: Dev, b: Dev) {
    const [ra, rb] = await Promise.all([a.coordinator.syncVault(vault), b.coordinator.syncVault(vault)])
    const aConflicts = await a.repo.getConflictRecords()
    const bConflicts = await b.repo.getConflictRecords()
    return { ra, rb, aConflicts, bConflicts }
  }

  /** Content-level view of a device: live records (id:version:first byte) in a stable order. */
  async function view(dev: Dev, vault: string): Promise<string[]> {
    return (await dev.repo.listRecords(vault)).map((r) => `${r.id}:${r.version}:${r.ciphertext[0]}`).sort()
  }

  /** Resolves the loser's single conflict, then syncs loser then winner and returns both views. */
  async function resolveAndConverge(vault: string, loser: Dev, winner: Dev, conflictId: string, strategy: Strategy) {
    const duplicate = strategy === 'keep-both' ? envelope(vault, crypto.randomUUID(), 1) : undefined
    const result = await loser.repo.resolveConflict(vault, conflictId, strategy, clock.t, duplicate)
    expect(result.status).toBe('resolved')
    expect(await loser.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
    expect(await winner.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
    expect(await loser.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
    expect(await loser.repo.getConflictRecords()).toEqual([])
    return { loserView: await view(loser, vault), winnerView: await view(winner, vault), result }
  }

  const RACE_REPEATS = 3
  const STRATEGIES: Strategy[] = ['keep-local', 'keep-remote', 'keep-both']

  for (const strategy of STRATEGIES) {
    it(`scenario 3 (live, concurrent, ${strategy}): both devices edit the same record at once; exactly one wins, the other gets a conflict, nothing is lost, and resolution converges (repeated ${RACE_REPEATS}x)`, async () => {
      for (let run = 0; run < RACE_REPEATS; run++) {
        const { vault, recordId, a, b } = await startingState(`edit-${strategy}-${run}`)
        await a.repo.saveRecordIfVersionMatches(envelope(vault, recordId, 2, 20), 1)
        await b.repo.saveRecordIfVersionMatches(envelope(vault, recordId, 2, 30), 1)

        const { ra, rb, aConflicts, bConflicts } = await race(vault, a, b)
        // Exactly one acknowledged, exactly one rejected: no silent overwrite, no double-apply.
        const acknowledged = (ra.status === 'completed' ? ra.acknowledged : 0) + (rb.status === 'completed' ? rb.acknowledged : 0)
        expect(acknowledged).toBe(1)
        const { loser, winner, pushConflict } = pickLoser(a, b, aConflicts, bConflicts)
        expect(pushConflict).toMatchObject({ source: 'push', localVersion: 2, remoteVersion: 2 })
        // The loser's own edit is still intact locally while the conflict is open.
        expect((await loser.repo.getRecord(vault, recordId))?.ciphertext[0]).toBe(loser === a ? 20 : 30)

        const { loserView, winnerView } = await resolveAndConverge(vault, loser, winner, pushConflict.conflictId, strategy)
        expect(loserView).toEqual(winnerView)
        const winnerByte = winner === a ? 20 : 30
        const loserByte = loser === a ? 20 : 30
        if (strategy === 'keep-local') expect(winnerView).toEqual([`${recordId}:3:${loserByte}`])
        if (strategy === 'keep-remote') expect(winnerView).toEqual([`${recordId}:2:${winnerByte}`])
        if (strategy === 'keep-both') {
          expect(winnerView).toHaveLength(2)
          expect(winnerView).toContain(`${recordId}:2:${winnerByte}`)
        }
      }
    }, 60_000)
  }

  for (const strategy of ['keep-local', 'keep-remote'] as const) {
    it(`scenario 4a (live, concurrent, ${strategy}): both devices delete the same record at once; the loser's conflict resolves and both converge on a consistent tombstone state (repeated ${RACE_REPEATS}x)`, async () => {
      for (let run = 0; run < RACE_REPEATS; run++) {
        const { vault, recordId, a, b } = await startingState(`del-${strategy}-${run}`)
        expect(await a.repo.deleteRecord(vault, recordId, 1, 10)).toBe(true)
        expect(await b.repo.deleteRecord(vault, recordId, 1, 11)).toBe(true)

        const { ra, rb, aConflicts, bConflicts } = await race(vault, a, b)
        expect(ra.status).toBe('completed')
        expect(rb.status).toBe('completed')
        // Either the server treats the second delete as already satisfied (no conflict) or it
        // reports a conflict; it must never leave the record live on either device.
        if (aConflicts.length + bConflicts.length > 0) {
          const { loser, winner, pushConflict } = pickLoser(a, b, aConflicts, bConflicts)
          expect(pushConflict.remoteDeletedAtMs).not.toBeNull()
          const { loserView, winnerView } = await resolveAndConverge(vault, loser, winner, pushConflict.conflictId, strategy)
          expect(loserView).toEqual(winnerView)
        } else {
          expect(await a.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
          expect(await b.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
        }
        expect(await view(a, vault)).toEqual([])
        expect(await view(b, vault)).toEqual([])
        expect(await a.repo.getRecord(vault, recordId)).toBeNull()
        expect(await b.repo.getRecord(vault, recordId)).toBeNull()
      }
    }, 60_000)
  }

  for (const strategy of STRATEGIES) {
    it(`scenario 4b (live, concurrent, ${strategy}): one device edits while the other deletes the same record at once; the loser's conflict never silently discards either side (repeated ${RACE_REPEATS}x)`, async () => {
      for (let run = 0; run < RACE_REPEATS; run++) {
        const { vault, recordId, a, b } = await startingState(`editdel-${strategy}-${run}`)
        await a.repo.saveRecordIfVersionMatches(envelope(vault, recordId, 2, 20), 1)
        expect(await b.repo.deleteRecord(vault, recordId, 1, 11)).toBe(true)

        const { ra, rb, aConflicts, bConflicts } = await race(vault, a, b)
        expect(ra.status).toBe('completed')
        expect(rb.status).toBe('completed')
        const { loser, winner, pushConflict: conflict } = pickLoser(a, b, aConflicts, bConflicts)
        const loserEditedLive = loser === a // a edited (live record), b deleted (tombstone)

        // While the conflict is open, the loser's own side is still intact.
        if (loserEditedLive) expect((await loser.repo.getRecord(vault, recordId))?.ciphertext[0]).toBe(20)
        else expect(await loser.repo.getRecord(vault, recordId)).toBeNull()

        if (strategy === 'keep-both' && !loserEditedLive) {
          // Nothing to duplicate when the loser's side is only a tombstone: refused, nothing written.
          const refused = await loser.repo.resolveConflict(vault, conflict.conflictId, 'keep-both', clock.t, envelope(vault, crypto.randomUUID(), 1))
          expect(refused).toEqual({ status: 'refused', reason: 'nothing-to-duplicate' })
          expect(await loser.repo.getConflictRecords()).toHaveLength(1)
          continue
        }
        if (strategy === 'keep-local' && loserEditedLive) {
          // The server correctly refuses an edit over a tombstone, so re-proposing the edit
          // yields a NEW push conflict (remote = the deletion) with the local edit still intact.
          const result = await loser.repo.resolveConflict(vault, conflict.conflictId, 'keep-local', clock.t)
          expect(result.status).toBe('resolved')
          expect(await loser.coordinator.syncVault(vault)).toMatchObject({ status: 'completed' })
          const again = (await loser.repo.getConflictRecords()).filter((c) => c.source === 'push')
          expect(again).toHaveLength(1)
          expect(again[0].remoteDeletedAtMs).not.toBeNull()
          expect((await loser.repo.getRecord(vault, recordId))?.ciphertext[0]).toBe(20)
          // The winner's tombstone is untouched, and resolving with keep-remote now converges.
          expect(await view(winner, vault)).toEqual([])
          const final = await loser.repo.resolveConflict(vault, again[0].conflictId, 'keep-remote', clock.t)
          expect(final.status).toBe('resolved')
          expect(await view(loser, vault)).toEqual([])
          continue
        }
        const { loserView, winnerView } = await resolveAndConverge(vault, loser, winner, conflict.conflictId, strategy)
        expect(loserView).toEqual(winnerView)
        if (strategy === 'keep-remote') {
          // Winner's state prevails: edit wins if a was the winner, deletion if b was.
          expect(winnerView).toEqual(loserEditedLive ? [] : [`${recordId}:2:20`])
        }
        if (strategy === 'keep-local') {
          // Loser's state is re-proposed against the latest remote version and accepted.
          expect(winnerView.length === 1).toBe(loserEditedLive)
        }
      }
    }, 60_000)
  }
})
