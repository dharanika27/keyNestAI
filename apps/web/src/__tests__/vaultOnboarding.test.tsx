import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../App'
import { VaultProvider, repository } from '../vault/VaultContext'
import { AuthProvider } from '../auth/AuthContext'
import { SyncProvider } from '../sync/SyncContext'
import { getActiveVaultId } from '../storage/activeVaultPointer'
import { encodeBase64 } from '@keynest/shared'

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
})

describe('Vault onboarding — anonymous device', () => {
  it(
    'offers signing in to find an existing vault and creating a new one, together, with neither forced',
    async () => {
      renderApp()

      const heading = await screen.findByRole('heading', { name: /set up this device/i })
      const screenRoot = heading.closest('main') ?? document.body
      expect(within(screenRoot).getByLabelText(/^email$/i)).toBeInTheDocument()
      expect(within(screenRoot).getByRole('button', { name: /^sign in$/i })).toBeInTheDocument()
      expect(within(screenRoot).getByRole('button', { name: /create a new vault instead/i })).toBeInTheDocument()
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('Vault onboarding — authenticated discovery', () => {
  it(
    'shows an existing account vault with an explicit join option',
    async () => {
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: '11111111-1111-4111-8111-111111111111', format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })

        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))

        expect(await screen.findByText(/your account already has a vault set up/i)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /^join this vault$/i })).toBeInTheDocument()
        // The create option must stay reachable — joining is offered, never forced.
        expect(screen.getByRole('button', { name: /create a new vault instead/i })).toBeInTheDocument()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'shows an empty state (never an error) when the account has no existing vault, and still offers creation',
    async () => {
      const fetchSpy = mockAuthAndDiscovery({ 'newuser@example.test': [] })
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })

        await user.type(screen.getByLabelText(/^email$/i), 'newuser@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))

        expect(await screen.findByText(/no existing vault was found/i)).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /^join this vault$/i })).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: /create a new vault instead/i })).toBeInTheDocument()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'joining fetches that vaults full metadata and hands off to the existing unlock screen',
    async () => {
      const vaultId = '22222222-2222-4222-8222-222222222222'
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: vaultId, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })

        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await screen.findByRole('button', { name: /^join this vault$/i })

        await user.click(screen.getByRole('button', { name: /^join this vault$/i }))

        // The existing, already-tested locked/unlock flow takes over — no new password UI.
        expect(await screen.findByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()
        expect(screen.queryByRole('heading', { name: /set up this device/i })).not.toBeInTheDocument()
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'a failed join (e.g. IndexedDB write failure) leaves no partial state, and a retry afterward succeeds cleanly',
    async () => {
      const vaultId = '55555555-5555-4555-8555-555555555555'
      const fetchSpy = mockAuthAndDiscovery({
        'owner@example.test': [{ id: vaultId, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }],
      })
      const saveSpy = vi.spyOn(repository, 'saveVaultMetadata').mockRejectedValueOnce(
        new Error('synthetic IndexedDB write failure'),
      )
      try {
        const user = userEvent.setup()
        renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })

        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await user.click(await screen.findByRole('button', { name: /^join this vault$/i }))

        // The failure surfaces inline — the screen does not crash, and does not silently
        // advance past it.
        expect(await screen.findByRole('alert')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: /set up this device/i })).toBeInTheDocument()
        // Neither the active-vault pointer nor the in-memory app state advanced: a
        // half-written metadata row with no corresponding pointer, or a pointer with no
        // metadata behind it, would both be exactly the "partially initialized" state this
        // is meant to rule out.
        expect(getActiveVaultId()).toBeNull()
        expect(await repository.getVaultMetadata(vaultId)).toBeNull()
        expect(screen.getByRole('button', { name: /^join this vault$/i })).not.toBeDisabled()

        // The mock only rejects once — retrying re-fetches metadata and re-attempts the
        // same (idempotent) write, which now succeeds.
        await user.click(screen.getByRole('button', { name: /^join this vault$/i }))
        expect(await screen.findByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()
        expect(getActiveVaultId()).toBe(vaultId)
        expect(await repository.getVaultMetadata(vaultId)).not.toBeNull()
      } finally {
        fetchSpy.mockRestore()
        saveSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('Vault onboarding — cross-account isolation', () => {
  it(
    'two different accounts, in two independent sessions, each see only their own vault — never the others',
    async () => {
      const vaultForA = { id: '33333333-3333-4333-8333-333333333333', format_version: 1 as const, kdf_tier: 'desktop_moderate' as const, created_at_ms: 1700000000000 }
      const vaultForB = { id: '44444444-4444-4444-8444-444444444444', format_version: 1 as const, kdf_tier: 'desktop_moderate' as const, created_at_ms: 1700000000001 }
      const fetchSpy = mockAuthAndDiscovery({
        'account-a@example.test': [vaultForA],
        'account-b@example.test': [vaultForB],
      })
      try {
        const user = userEvent.setup()

        const firstRender = renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })
        await user.type(screen.getByLabelText(/^email$/i), 'account-a@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        await screen.findByRole('button', { name: /^join this vault$/i })
        expect(screen.getByText(/^created /i)).toBeInTheDocument()
        firstRender.unmount()

        renderApp()
        await screen.findByRole('heading', { name: /set up this device/i })
        await user.type(screen.getByLabelText(/^email$/i), 'account-b@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))

        // Account B's own vault appears...
        const joinButton = await screen.findByRole('button', { name: /^join this vault$/i })
        await user.click(joinButton)
        expect(await screen.findByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()

        // ...and the actual network call that fetched metadata to join targeted B's vault
        // id, never A's — confirming no cross-account leakage through this screen.
        const joinedVaultIds = fetchSpy.mock.calls
          .map((call) => String(call[0]))
          .filter((path) => /\/api\/v1\/vaults\/[0-9a-f-]+$/.test(path))
        expect(joinedVaultIds.some((path) => path.endsWith(vaultForB.id))).toBe(true)
        expect(joinedVaultIds.some((path) => path.endsWith(vaultForA.id))).toBe(false)
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )
})

describe('Vault onboarding — retries and join failures', () => {
  it(
    'retries account discovery after a network failure without treating it as an empty account',
    async () => {
      let discoveryCalls = 0
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const path = String(input)
        if (path.endsWith('/auth/login')) return jsonResponse(200, { access_token: 'memory-token', token_type: 'bearer', expires_in: 900 })
        if (path.endsWith('/auth/me')) return jsonResponse(200, { id: 'user-1', email: 'owner@example.test' })
        if (path.endsWith('/api/v1/vaults')) {
          discoveryCalls += 1
          if (discoveryCalls === 1) throw new TypeError('offline')
          return jsonResponse(200, [])
        }
        throw new Error('Unexpected request: ' + path + ' ' + String(init?.method ?? 'GET'))
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))

        expect(await screen.findByRole('alert')).toHaveTextContent(/could not check your account/i)
        expect(screen.queryByText(/no existing vault was found/i)).not.toBeInTheDocument()

        await user.click(screen.getByRole('button', { name: /^try again$/i }))
        expect(await screen.findByText(/no existing vault was found/i)).toBeInTheDocument()
        expect(discoveryCalls).toBe(2)
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )

  it(
    'keeps join available after a transient metadata error, retries safely, and never creates a new vault while joining',
    async () => {
      const vaultId = '88888888-8888-4888-8888-888888888888'
      let metadataCalls = 0
      let createCalls = 0
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const path = String(input)
        if (path.endsWith('/auth/login')) return jsonResponse(200, { access_token: 'memory-token', token_type: 'bearer', expires_in: 900 })
        if (path.endsWith('/auth/me')) return jsonResponse(200, { id: 'user-1', email: 'owner@example.test' })
        if (path === '/api/v1/vaults' && init?.method !== 'POST') {
          return jsonResponse(200, [{ id: vaultId, format_version: 1, kdf_tier: 'desktop_moderate', created_at_ms: 1700000000000 }])
        }
        if (path === '/api/v1/vaults' && init?.method === 'POST') {
          createCalls += 1
          return jsonResponse(201, {})
        }
        if (path.endsWith('/' + vaultId)) {
          metadataCalls += 1
          if (metadataCalls === 1) return jsonResponse(503, { detail: 'unavailable' })
          return jsonResponse(200, {
            id: vaultId,
            format_version: 1,
            kdf_tier: 'desktop_moderate',
            wrapped_vault_key_b64: encodeBase64(new Uint8Array(73).fill(2)),
            kdf_salt_b64: encodeBase64(new Uint8Array(16).fill(1)),
            created_at_ms: 1700000000000,
          })
        }
        throw new Error('Unexpected request: ' + path)
      })
      try {
        const user = userEvent.setup()
        renderApp()
        await user.type(screen.getByLabelText(/^email$/i), 'owner@example.test')
        await user.type(screen.getByLabelText(/^account password$/i), SYNTHETIC_ACCOUNT_PASSWORD)
        await user.click(screen.getByRole('button', { name: /^sign in$/i }))
        const join = await screen.findByRole('button', { name: /^join this vault$/i })

        await user.click(join)
        expect(await screen.findByRole('alert')).toHaveTextContent(/could not retrieve this vault/i)
        expect(getActiveVaultId()).toBeNull()
        expect(await repository.getVaultMetadata(vaultId)).toBeNull()
        expect(join).not.toBeDisabled()

        await user.click(join)
        expect(await screen.findByRole('heading', { name: /unlock your vault/i })).toBeInTheDocument()
        expect(metadataCalls).toBe(2)
        expect(createCalls).toBe(0)
      } finally {
        fetchSpy.mockRestore()
      }
    },
    WORKFLOW_TIMEOUT_MS,
  )
})