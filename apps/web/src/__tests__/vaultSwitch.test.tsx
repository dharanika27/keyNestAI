import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../App'
import { VaultProvider, repository } from '../vault/VaultContext'
import { AuthProvider } from '../auth/AuthContext'
import { SyncProvider } from '../sync/SyncContext'
import { getActiveVaultId } from '../storage/activeVaultPointer'
import { encodeBase64, VaultSession } from '@keynest/shared'
import { setActiveVaultId } from '../storage/activeVaultPointer'

const SYNTHETIC_ACCOUNT_PASSWORD = 'synthetic-account-password-123'
const WORKFLOW_TIMEOUT_MS = 30_000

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

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface MockVault {
  id: string
  format_version: 1
  kdf_tier: 'desktop_moderate' | 'mobile_constrained'
  created_at_ms: number
}

/** Mocks exactly the auth + vault-discovery endpoints this screen calls, keyed by email so
 * two different accounts in the same test can have two different vault lists — the
 * frontend equivalent of the backend's account-scoped isolation. */
function mockAuthAndDiscovery(accountsToVaults: Record<string, MockVault[]>) {
  let signedInEmail: string | null = null
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input)
    if (path.endsWith('/auth/login')) {
      const body = JSON.parse(String(init?.body)) as { email: string }
      signedInEmail = body.email
      return jsonResponse(200, { access_token: `token-for-${body.email}`, token_type: 'bearer', expires_in: 900 })
    }
    if (path.endsWith('/auth/me')) {
      return jsonResponse(200, { id: `user-${signedInEmail}`, email: signedInEmail })
    }
    if (path.endsWith('/api/v1/vaults')) {
      const vaults = signedInEmail ? accountsToVaults[signedInEmail] ?? [] : []
      return jsonResponse(200, vaults)
    }
    if (path.match(/\/api\/v1\/vaults\/[^/]+$/)) {
      const vaultId = path.split('/').pop()
      return jsonResponse(200, {
        id: vaultId,
        format_version: 1,
        kdf_tier: 'desktop_moderate',
        wrapped_vault_key_b64: encodeBase64(new Uint8Array(73)),
        kdf_salt_b64: encodeBase64(new Uint8Array(16)),
        created_at_ms: 1700000000000,
      })
    }
    throw new Error(`unexpected fetch: ${path}`)
  })
}

beforeEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
})

const OTHER_VAULT_ID = '66666666-6666-4666-8666-666666666666'
const FAILING_JOIN_VAULT_ID = '77777777-7777-4777-8777-777777777777'

/** Creates a real local vault with one synthetic record and points the app at it, exactly the
 * state of a device that is already in use. Returns what must survive any switch. */
async function seedExistingLocalVault() {
  const session = await VaultSession.create('synthetic-master-password-1', { repository })
  const record = await session.addRecord({ title: 'Existing Local Login', password: 'synthetic-local-secret' })
  const deleted = await session.addRecord({ title: 'Existing Local Tombstone', password: 'synthetic-deleted-secret' })
  await session.deleteRecord(deleted.id)
  session.lock()
  setActiveVaultId(session.vaultId)
  return { vaultId: session.vaultId, recordId: record.id, deletedRecordId: deleted.id }
}

describe('Switching away from an existing local vault (Milestone 6.6)', () => {
  it(
    'declining the confirmation changes nothing: still on the unlock screen, pointer and data untouched',
    async () => {
      const existing = await seedExistingLocalVault()
      vi.spyOn(window, 'confirm').mockReturnValue(false)
      const user = userEvent.setup()
      renderApp()

      await screen.findByRole('heading', { name: /unlock your vault/i })
      await user.click(screen.getByRole('button', { name: /this isn't my vault/i }))

      expect(window.confirm).toHaveBeenCalledOnce()
      expect(screen.getByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()
      expect(getActiveVaultId()).toBe(existing.vaultId)
      expect(await repository.getRecord(existing.vaultId, existing.recordId)).not.toBeNull()
      expect((await repository.getTombstones(existing.vaultId)).some((row) => row.recordId === existing.deletedRecordId)).toBe(true)
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'confirming moves to onboarding without deleting anything; joining another vault repoints the device, the previous vault and its encrypted records stay inert in IndexedDB, and a wrong master password keeps the joined vault locked',
    async () => {
      const existing = await seedExistingLocalVault()
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: OTHER_VAULT_ID, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /unlock your vault/i })
        await user.click(screen.getByRole('button', { name: /this isn't my vault/i }))
        expect(confirmSpy).toHaveBeenCalledOnce()

        // Onboarding is offered; nothing was created or deleted by getting here.
        await screen.findByRole('heading', { name: /set up this device/i })
        expect(getActiveVaultId()).toBeNull()
        expect(await repository.getVaultMetadata(existing.vaultId)).not.toBeNull()
        expect(await repository.getRecord(existing.vaultId, existing.recordId)).not.toBeNull()

        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await user.click(await screen.findByRole('button', { name: /^join this vault$/i }))

        await screen.findByRole('heading', { name: /unlock your vault/i })
        expect(getActiveVaultId()).toBe(OTHER_VAULT_ID)
        // The previous vault is untouched and was never overwritten by the join.
        expect(await repository.getVaultMetadata(existing.vaultId)).not.toBeNull()
        expect((await repository.getRecord(existing.vaultId, existing.recordId))?.version).toBe(1)
        expect((await repository.getTombstones(existing.vaultId)).some((row) => row.recordId === existing.deletedRecordId)).toBe(true)

        // Wrong master password for the joined vault: rejected, stays locked, nothing changes.
        await user.type(screen.getByLabelText(/master password/i), 'wrong-master-password')
        await user.click(screen.getByRole('button', { name: /^unlock$/i }))
        expect(await screen.findByRole('alert')).toHaveTextContent(/incorrect master password/i)
        expect(screen.getByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()
        expect(getActiveVaultId()).toBe(OTHER_VAULT_ID)
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'a failure while saving the joined vault leaves the device on onboarding with the previous vault intact, and nothing is replaced silently',
    async () => {
      const existing = await seedExistingLocalVault()
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: FAILING_JOIN_VAULT_ID, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      const existingOutbox = await repository.listOutboxEntries(existing.vaultId)
      const existingTombstones = await repository.getTombstones(existing.vaultId)
      const saveSpy = vi.spyOn(repository, 'saveVaultMetadata').mockRejectedValueOnce(new Error('synthetic write failure'))
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /unlock your vault/i })
        await user.click(screen.getByRole('button', { name: /this isn't my vault/i }))
        await screen.findByRole('heading', { name: /set up this device/i })
        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await user.click(await screen.findByRole('button', { name: /^join this vault$/i }))

        expect(await screen.findByRole('alert')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: /set up this device/i })).toBeInTheDocument()
        expect(getActiveVaultId()).toBeNull()
        expect(await repository.getVaultMetadata(FAILING_JOIN_VAULT_ID)).toBeNull()
        expect(await repository.getRecord(existing.vaultId, existing.recordId)).not.toBeNull()
        expect(await repository.listOutboxEntries(existing.vaultId)).toEqual(existingOutbox)
        expect(await repository.getTombstones(existing.vaultId)).toEqual(existingTombstones)
        expect(saveSpy).toHaveBeenCalledOnce()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'rejoining a forgotten vault whose server key material differs from the local copy is refused, and the local copy is not overwritten',
    async () => {
      const existing = await seedExistingLocalVault()
      const localBefore = await repository.getVaultMetadata(existing.vaultId)
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      // The mocked server answers with all-zero key material, which differs from the real local one.
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: existing.vaultId, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /unlock your vault/i })
        await user.click(screen.getByRole('button', { name: /this isn't my vault/i }))
        await screen.findByRole('heading', { name: /set up this device/i })
        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await user.click(await screen.findByRole('button', { name: /^join this vault$/i }))

        expect(await screen.findByRole('alert')).toBeInTheDocument()
        expect(getActiveVaultId()).toBeNull()
        expect(await repository.getVaultMetadata(existing.vaultId)).toEqual(localBefore)
        expect(await repository.getRecord(existing.vaultId, existing.recordId)).not.toBeNull()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )
})
