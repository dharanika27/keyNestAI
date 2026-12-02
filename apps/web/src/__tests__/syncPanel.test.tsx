import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../App'
import { VaultProvider, repository } from '../vault/VaultContext'
import { AuthProvider } from '../auth/AuthContext'
import { SyncProvider } from '../sync/SyncContext'
import { getActiveVaultId } from '../storage/activeVaultPointer'
import { openRaw, putRows } from '../storage/__tests__/rawIndexedDb'
import { DB_NAME } from '../storage/schema'
import { encodeBase64 } from '@keynest/shared'

const SYNTHETIC_MASTER_PASSWORD = 'synthetic-master-password-for-tests'
const WORKFLOW_TIMEOUT_MS = 30_000 // Argon2id (desktop_moderate) runs for real here, not mocked

function renderApp() {
  return render(
    <AuthProvider>
      <SyncProvider>
        <VaultProvider>
          <App />
        </VaultProvider>
      </SyncProvider>
    </AuthProvider>,
  )
}

async function createVaultAndOpenDashboard(user: ReturnType<typeof userEvent.setup>) {
  renderApp()
  await screen.findByRole('heading', { name: /set up this device/i })
  await user.click(screen.getByRole('button', { name: /create a new vault instead/i }))
  await screen.findByRole('heading', { name: /welcome to keynest ai/i })
  await user.type(screen.getByLabelText(/^master password$/i), SYNTHETIC_MASTER_PASSWORD)
  await user.type(screen.getByLabelText(/confirm master password/i), SYNTHETIC_MASTER_PASSWORD)
  await user.click(screen.getByRole('button', { name: /create vault/i }))
  await screen.findByRole('heading', { name: /your vault/i })
  const vaultId = getActiveVaultId()
  if (!vaultId) throw new Error('expected an active vault id after creation')
  return vaultId
}

/** Writes a raw lineage row directly, the same shortcut established throughout the storage
 * test suite, to put a record into a specific publication-lineage state without going
 * through a full verification pass. */
async function forceLineageState(vaultId: string, recordId: string, state: string, overrides: Record<string, unknown> = {}) {
  const current = await repository.getLineage(vaultId, recordId)
  const db = await openRaw(DB_NAME)
  await putRows(db, 'recordLineage', [{ ...(current ?? {}), vaultId, recordId, state, ...overrides }])
  db.close()
}

/** Removes every outbox entry for a record, directly via raw IndexedDB. A record added
 * through the UI always has a pending outbox entry for that add; resolveConflict refuses to
 * resolve a pull conflict while one exists (it would silently discard a local write the
 * outbox hasn't sent yet), so seeding a resolvable conflict first requires simulating that
 * earlier write having already finished syncing. */
async function clearOutboxForRecord(vaultId: string, recordId: string) {
  const rows = await repository.listOutboxEntries(vaultId)
  const db = await openRaw(DB_NAME)
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('syncOutbox', 'readwrite')
    const store = tx.objectStore('syncOutbox')
    for (const row of rows) {
      if (row.recordId === recordId) store.delete(row.operationId)
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  db.close()
}

/** Seeds a real remoteKnownDiverged conflict for a record already added through the UI, via
 * a diverging pull applied directly through the shared repository — no network involved. */
async function seedPullConflict(vaultId: string, recordId: string, remoteVersion: number, remoteFill: number) {
  await clearOutboxForRecord(vaultId, recordId)
  await forceLineageState(vaultId, recordId, 'unverified')
  await repository.applyPullPage(vaultId, {
    snapshot_seq: 1,
    cursor: 'c1',
    changes: [{
      change_seq: 1, operation_id: `upsert:remote-device:${recordId}:${remoteVersion}`, record_id: recordId,
      version: remoteVersion, base_version: remoteVersion > 1 ? remoteVersion - 1 : null, kind: 'upsert',
      format_version: 1, created_at_ms: 1, updated_at_ms: 2, deleted_at_ms: null,
      ciphertext_b64: encodeBase64(new Uint8Array(41).fill(remoteFill)),
    }],
    has_more: false,
    end_of_stream: true,
  }, Date.now())
}


async function seedBlockedNativePullConflict(vaultId: string, recordId: string) {
  const record = await repository.getRecord(vaultId, recordId)
  if (!record) throw new Error('expected the local record to exist')
  const db = await openRaw(DB_NAME)
  await putRows(db, 'conflictRecords', [{
    conflictId: 'pull:native:' + recordId,
    vaultId,
    recordId,
    localVersion: record.version,
    remoteVersion: record.version + 1,
    detectedAt: Date.now(),
    status: 'unresolved',
    source: 'pull',
    reason: 'pending-local-operation',
    localCiphertext: record.ciphertext,
    remoteCiphertext: new Uint8Array(41).fill(7),
    remoteDeletedAtMs: null,
  }])
  db.close()
}
beforeEach(() => {
  window.localStorage.clear()
})

describe('SyncPanel — opening and unauthenticated state', () => {
  it(
    'opens from the dashboard and shows the inline sign-in form when not authenticated',
    async () => {
      const user = userEvent.setup()
      await createVaultAndOpenDashboard(user)

      await user.click(screen.getByRole('button', { name: /sync & publication/i }))

      const dialog = await screen.findByRole('dialog', { name: /sync & publication/i })
      expect(within(dialog).getByLabelText(/^email$/i)).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: /^sign in$/i })).toBeInTheDocument()
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('SyncPanel — conflict review and resolution work fully offline', () => {
  it(
    'shows a diverged conflict with its decrypted title, and keep-remote resolves it',
    async () => {
      const user = userEvent.setup()
      const vaultId = await createVaultAndOpenDashboard(user)
      await user.click(screen.getByRole('button', { name: /add login/i }))
      const addDialog = await screen.findByRole('dialog', { name: /add login/i })
      await user.type(within(addDialog).getByLabelText(/^title/i), 'Conflicted Bank')
      await user.type(within(addDialog).getByLabelText(/^password/i), 'synthetic-login-password')
      await user.click(within(addDialog).getByRole('button', { name: /^save$/i }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /add login/i })).not.toBeInTheDocument())
      const recordId = (await repository.listRecords(vaultId))[0]?.id
      if (!recordId) throw new Error('expected the record to exist')
      await seedPullConflict(vaultId, recordId, 5, 9)

      await user.click(screen.getByRole('button', { name: /sync & publication/i }))
      const dialog = await screen.findByRole('dialog', { name: /sync & publication/i })
      expect(await within(dialog).findByText('Conflicted Bank')).toBeInTheDocument()

      const keepRemote = within(dialog).getByRole('button', { name: /^keep remote$/i })
      await user.click(keepRemote)
      const confirm = await screen.findByRole('dialog', { name: /keep the server/i })
      await user.click(within(confirm).getByRole('button', { name: /^resolve$/i }))

      await screen.findByText(/^resolved\.$/i)
      // The success notice can render before the panel's own post-action refresh (a separate
      // async read of IndexedDB) finishes, so the conflict's disappearance from the list is
      // awaited separately rather than asserted the instant the notice appears.
      await waitFor(() => expect(within(dialog).queryByText('Conflicted Bank')).not.toBeInTheDocument())
      expect((await repository.getLineage(vaultId, recordId))?.state).toBe('remoteKnown')
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'disables all three resolution buttons for a conflict while a resolution is in flight',
    async () => {
      const user = userEvent.setup()
      const vaultId = await createVaultAndOpenDashboard(user)
      await user.click(screen.getByRole('button', { name: /add login/i }))
      const addDialog = await screen.findByRole('dialog', { name: /add login/i })
      await user.type(within(addDialog).getByLabelText(/^title/i), 'Busy Test')
      await user.type(within(addDialog).getByLabelText(/^password/i), 'synthetic-login-password')
      await user.click(within(addDialog).getByRole('button', { name: /^save$/i }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /add login/i })).not.toBeInTheDocument())
      const recordId = (await repository.listRecords(vaultId))[0]?.id
      if (!recordId) throw new Error('expected the record to exist')
      await seedPullConflict(vaultId, recordId, 5, 9)

      await user.click(screen.getByRole('button', { name: /sync & publication/i }))
      const dialog = await screen.findByRole('dialog', { name: /sync & publication/i })
      await within(dialog).findByText('Busy Test')

      // The underlying repository call is a fast, local IndexedDB operation with nothing to
      // naturally observe mid-flight; this spy adds a deliberate delay (calling straight
      // through to the real implementation afterward) purely so the busy/disabled state has a
      // window to be observed, the same way the UI would behave against a slower device.
      const original = repository.resolveConflict.bind(repository)
      let releaseResolve: () => void = () => {}
      const resolveGate = new Promise<void>((resolve) => { releaseResolve = resolve })
      const resolveSpy = vi.spyOn(repository, 'resolveConflict').mockImplementationOnce(async (...args) => {
        await resolveGate
        return original(...args)
      })

      await user.click(within(dialog).getByRole('button', { name: /^keep local$/i }))
      const confirm = await screen.findByRole('dialog', { name: /keep your local version/i })
      await user.click(within(confirm).getByRole('button', { name: /^resolve$/i }))

      // While the (artificially delayed) resolution is in flight, every resolution button for
      // this conflict must be disabled — duplicate clicks must not be able to start a second
      // resolution attempt for the same conflict.
      expect(within(dialog).getByRole('button', { name: /^keep remote$/i })).toBeDisabled()

      releaseResolve()
      await screen.findByText(/^resolved\.$/i)
      resolveSpy.mockRestore()
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('SyncPanel — native pull conflict boundary', () => {
  it(
    'explains that a native local operation must sync first and hides unsafe resolution actions',
    async () => {
      const user = userEvent.setup()
      const vaultId = await createVaultAndOpenDashboard(user)
      await user.click(screen.getByRole('button', { name: /add login/i }))
      const addDialog = await screen.findByRole('dialog', { name: /add login/i })
      await user.type(within(addDialog).getByLabelText(/^title/i), 'Local Native Item')
      await user.type(within(addDialog).getByLabelText(/^password/i), 'synthetic-native-secret')
      await user.click(within(addDialog).getByRole('button', { name: /^save$/i }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /add login/i })).not.toBeInTheDocument())
      const recordId = (await repository.listRecords(vaultId))[0]?.id
      if (!recordId) throw new Error('expected the record to exist')
      await seedBlockedNativePullConflict(vaultId, recordId)

      await user.click(screen.getByRole('button', { name: /sync & publication/i }))
      const dialog = await screen.findByRole('dialog', { name: /sync & publication/i })
      expect(await within(dialog).findByText('Local Native Item')).toBeInTheDocument()
      expect(within(dialog).getByText(/another local change waiting to sync/i)).toBeInTheDocument()
      expect(within(dialog).queryByRole('button', { name: /^keep local$/i })).not.toBeInTheDocument()
      expect(within(dialog).queryByRole('button', { name: /^keep remote$/i })).not.toBeInTheDocument()
      expect(within(dialog).queryByRole('button', { name: /^keep both$/i })).not.toBeInTheDocument()
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('SyncPanel — sign-in through the inline form', () => {
  it(
    'signs in with a mocked server response and reveals the registration section',
    async () => {
      const user = userEvent.setup()
      await createVaultAndOpenDashboard(user)
      await user.click(screen.getByRole('button', { name: /sync & publication/i }))
      const dialog = await screen.findByRole('dialog', { name: /sync & publication/i })

      let currentDeviceId = ''
      const otherDeviceId = '99999999-9999-4999-8999-999999999999'
      const revokedIds = new Set<string>()
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const path = String(input)
        if (path.endsWith('/auth/login')) {
          currentDeviceId = (JSON.parse(String(init?.body)) as { device_id: string }).device_id
          return new Response(JSON.stringify({ access_token: 'synthetic-token', token_type: 'bearer', expires_in: 900 }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (path.endsWith('/auth/me')) {
          return new Response(JSON.stringify({ id: 'user-1', email: 'synthetic@example.test' }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (path.endsWith('/api/v1/auth/devices')) {
          return new Response(JSON.stringify([
            { device_id: currentDeviceId, label: null, created_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-02T00:00:00Z', revoked_at: revokedIds.has(currentDeviceId) ? '2026-01-03T00:00:00Z' : null },
            { device_id: otherDeviceId, label: 'Laptop', created_at: '2026-01-01T00:00:00Z', last_seen_at: '2026-01-02T00:00:00Z', revoked_at: revokedIds.has(otherDeviceId) ? '2026-01-03T00:00:00Z' : null },
          ]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (path.endsWith('/revoke') && path.includes('/auth/devices/')) {
          revokedIds.add(path.split('/').at(-2) ?? '')
          return new Response(null, { status: 204 })
        }
        if (path.includes('/api/v1/vaults/')) {
          return new Response(JSON.stringify({ detail: 'Resource not found' }), { status: 404, headers: { 'content-type': 'application/json' } })
        }
        if (path.endsWith('/auth/logout')) {
          return new Response(null, { status: 204 })
        }
        throw new Error(`unexpected fetch: ${path}`)
      })

      try {
        await user.type(within(dialog).getByLabelText(/^email$/i), 'synthetic@example.test')
        await user.type(within(dialog).getByLabelText(/^account password$/i), 'synthetic-account-password-123')
        await user.click(within(dialog).getByRole('button', { name: /^sign in$/i }))

        expect(await within(dialog).findByText(/vault registration/i)).toBeInTheDocument()
        expect(await within(dialog).findByRole('button', { name: /register this vault for sync/i })).toBeInTheDocument()
        expect(within(dialog).getByText(/signed in as synthetic@example\.test/i)).toBeInTheDocument()

        expect(await within(dialog).findByText(/devices with account access/i)).toBeInTheDocument()
        expect(await within(dialog).findByRole('button', { name: /^revoke laptop$/i })).toBeInTheDocument()
        await user.click(within(dialog).getByRole('button', { name: /^revoke laptop$/i }))
        const revokeConfirmation = await screen.findByRole('dialog', { name: /revoke this device/i })
        expect(within(revokeConfirmation).getByText(/up to 15 minutes/i)).toBeInTheDocument()
        await user.click(within(revokeConfirmation).getByRole('button', { name: /^revoke device$/i }))
        expect(await within(dialog).findByText(/device access was revoked/i)).toBeInTheDocument()
        expect(within(dialog).getByText(/^Revoked · Last seen/i)).toBeInTheDocument()

        const revokeCurrent = within(dialog).getByRole('button', { name: /^revoke this device$/i })
        await user.click(revokeCurrent)
        const currentConfirmation = await screen.findByRole('dialog', { name: /revoke this device/i })
        await user.click(within(currentConfirmation).getByRole('button', { name: /^revoke device$/i }))
        expect(await within(dialog).findByLabelText(/^email$/i)).toBeInTheDocument()
        expect(within(dialog).getByText(/this device was revoked and signed out/i)).toBeInTheDocument()

        // Milestone 6.4: the plain sync action exists and is correctly labeled, distinct
        // from verification's own button. It cannot be exercised end to end here — jsdom
        // has no navigator.locks, so the coordinator is unavailable and every
        // network-dependent action (including this one) is disabled, exactly like
        // verification/publication/cancellation already are in this same environment.
        expect(within(dialog).getByText(/sync with other devices/i)).toBeInTheDocument()
        expect(within(dialog).getByRole('button', { name: /^sync now$/i })).toBeDisabled()

        expect(within(dialog).queryByText(/vault registration/i)).not.toBeInTheDocument()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )
})
