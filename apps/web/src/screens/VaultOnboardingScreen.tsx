import { useEffect, useState } from 'react'
import type { VaultMetadataRecord } from '@keynest/shared'
import { useAuth } from '../auth/authTypes'
import { InlineAuthForm } from '../auth/InlineAuthForm'
import { authClient } from '../api/authClient'
import { fetchVaultMetadataResult, listVaults, type VaultDiscoveryEntry } from '../api/vaultsClient'
import { toUserMessage } from '../lib/errorMessages'
import { CreateVaultScreen } from './CreateVaultScreen'

interface VaultOnboardingScreenProps {
  onCreate: (password: string) => Promise<void>
  onJoin: (metadata: VaultMetadataRecord) => Promise<void>
}

type DiscoveryState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'found'; vaults: VaultDiscoveryEntry[] }
  | { status: 'empty' }
  | { status: 'error'; message: string }

/**
 * Shown instead of going straight to vault creation whenever this device has no local
 * vault yet (VaultContext's `'no-vault'` state). Account sign-in is optional here, exactly
 * as everywhere else sync appears — a user who has never touched sync can still create a
 * vault immediately. A user who signs in sees their account's existing vault(s), if any,
 * and an explicit choice between joining one and creating a new one; "Create a new vault"
 * stays reachable at every step, and nothing here is ever chosen automatically.
 */
export function VaultOnboardingScreen({ onCreate, onJoin }: VaultOnboardingScreenProps) {
  const auth = useAuth()
  const [mode, setMode] = useState<'choice' | 'create'>('choice')
  const [discovery, setDiscovery] = useState<DiscoveryState>({ status: 'idle' })
  const [discoveryAttempt, setDiscoveryAttempt] = useState(0)
  const [joiningVaultId, setJoiningVaultId] = useState<string | null>(null)
  const [joinError, setJoinError] = useState<string | null>(null)

  useEffect(() => {
    if (auth.status !== 'authenticated') {
      setDiscovery({ status: 'idle' })
      return
    }
    let cancelled = false
    setDiscovery({ status: 'loading' })
    void listVaults(authClient).then((result) => {
      if (cancelled) return
      if (result === null) {
        setDiscovery({
          status: 'error',
          message: 'Could not check your account for an existing vault. Check your connection and try again.',
        })
      } else if (result.length === 0) {
        setDiscovery({ status: 'empty' })
      } else {
        setDiscovery({ status: 'found', vaults: result })
      }
    })
    return () => {
      cancelled = true
    }
  }, [auth.status, discoveryAttempt])

  async function handleJoin(vaultId: string) {
    if (joiningVaultId !== null) return
    setJoiningVaultId(vaultId)
    setJoinError(null)
    try {
      const result = await fetchVaultMetadataResult(authClient, vaultId)
      if (result.status === 'not-found') {
        setJoinError('This vault is no longer available to this account.')
        return
      }
      if (result.status === 'unavailable') {
        setJoinError('Could not retrieve this vault. Check your connection and try again.')
        return
      }
      if (result.status === 'invalid-metadata') {
        setJoinError('This vault returned invalid key metadata. Joining was refused and nothing was changed.')
        return
      }
      await onJoin(result.metadata)
    } catch (err) {
      setJoinError(toUserMessage(err))
    } finally {
      setJoiningVaultId(null)
    }
  }

  if (mode === 'create') {
    return (
      <div className="relative">
        <button
          type="button"
          onClick={() => setMode('choice')}
          className="absolute top-4 left-4 text-sm text-slate-500 underline hover:text-slate-700 dark:text-slate-400"
        >
          ← Back
        </button>
        <CreateVaultScreen onCreate={onCreate} />
      </div>
    )
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-6 px-4 py-10">
      <div>
        <h1 className="text-2xl font-semibold">Set up this device</h1>
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
          If you already use KeyNest AI on another device, sign in below to find your existing vault. An
          account is never required just to create a vault on this device.
        </p>
      </div>

      {auth.status !== 'authenticated' && (
        <InlineAuthForm description="Sign in to check whether your account already has a vault set up elsewhere. Your master password is never part of this — it stays local to each device and is never sent anywhere." />
      )}

      {auth.status === 'authenticated' && discovery.status === 'loading' && (
        <p className="text-sm text-slate-500" aria-live="polite">
          Checking your account for an existing vault…
        </p>
      )}

      {auth.status === 'authenticated' && discovery.status === 'error' && (
        <div>
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {discovery.message}
          </p>
          <button
            type="button"
            onClick={() => setDiscoveryAttempt((attempt) => attempt + 1)}
            className="mt-2 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-700"
          >
            Try again
          </button>
        </div>
      )}

      {auth.status === 'authenticated' && discovery.status === 'empty' && (
        <p className="text-sm text-slate-600 dark:text-slate-300">No existing vault was found for your account.</p>
      )}

      {auth.status === 'authenticated' && discovery.status === 'found' && (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Your account already has {discovery.vaults.length === 1 ? 'a vault' : `${discovery.vaults.length} vaults`} set
            up:
          </p>
          <ul className="flex flex-col gap-2">
            {discovery.vaults.map((vault) => (
              <li
                key={vault.vaultId}
                className="flex items-center justify-between gap-3 rounded-md border border-slate-200 px-4 py-3 dark:border-slate-700"
              >
                <span className="text-sm">Created {new Date(vault.createdAt).toLocaleDateString()}</span>
                <button
                  type="button"
                  onClick={() => void handleJoin(vault.vaultId)}
                  disabled={joiningVaultId !== null}
                  className="rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60 dark:bg-slate-100 dark:text-slate-900"
                >
                  {joiningVaultId === vault.vaultId ? 'Joining…' : 'Join this vault'}
                </button>
              </li>
            ))}
          </ul>
          {joinError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {joinError}
            </p>
          )}
        </div>
      )}

      <button
        type="button"
        onClick={() => setMode('create')}
        disabled={joiningVaultId !== null}
        className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
      >
        Create a new vault instead
      </button>
    </main>
  )
}
