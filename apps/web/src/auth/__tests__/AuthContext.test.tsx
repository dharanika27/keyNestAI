import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AuthProvider } from '../AuthContext'
import { useAuth } from '../authTypes'
import { VaultProvider, useVault } from '../../vault/VaultContext'

function jsonResponse(status: number, body: unknown = null): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function AuthProbe() {
  const auth = useAuth()
  return (
    <div>
      <span>{auth.status}</span>
      <span>{auth.remotePaused ? 'remote-paused' : 'remote-ready'}</span>
      <button type="button" onClick={() => { void auth.login('synthetic@example.test', 'synthetic-account-password').catch(() => undefined) }}>Login</button>
      <button type="button" onClick={() => { void auth.logout().catch(() => undefined) }}>Logout</button>
      {auth.error && <div role="alert">{auth.error}</div>}
    </div>
  )
}

function LocalVaultProbe() {
  const vault = useVault()
  return <div>{vault.state.status}</div>
}

describe('AuthProvider', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('updates authenticated state after login and current-user lookup', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const path = String(input)
      if (path.endsWith('/login')) return jsonResponse(200, { access_token: 'memory-token', token_type: 'bearer', expires_in: 900 })
      if (path.endsWith('/me')) return jsonResponse(200, { id: '00000000-0000-0000-0000-000000000001', email: 'synthetic@example.test' })
      throw new Error(`Unexpected path: ${path}`)
    }))

    const user = userEvent.setup()
    render(<AuthProvider><AuthProbe /></AuthProvider>)
    await user.click(screen.getByRole('button', { name: 'Login' }))

    expect(await screen.findByText('authenticated')).toBeInTheDocument()
    expect(screen.getByText('remote-ready')).toBeInTheDocument()
  })

  it('shows refresh/authentication failure as paused remote sync while logout state stays usable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { detail: 'Invalid refresh token' })))

    const user = userEvent.setup()
    render(<AuthProvider><AuthProbe /></AuthProvider>)
    await user.click(screen.getByRole('button', { name: 'Logout' }))

    expect(await screen.findByText('anonymous')).toBeInTheDocument()
    expect(screen.getByText('remote-paused')).toBeInTheDocument()
  })

  it('keeps local vault initialization available during logged-out or network-paused auth', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Offline') }))
    window.localStorage.clear()

    render(
      <AuthProvider>
        <VaultProvider>
          <LocalVaultProbe />
        </VaultProvider>
      </AuthProvider>,
    )

    expect(await screen.findByText(/^(no-vault|locked|unlocked|error)$/)).toBeInTheDocument()
  })
})
