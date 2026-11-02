import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { authClient } from '../api/authClient'
import { repository } from '../vault/VaultContext'
import { createBrowserLockManager, SyncCoordinator } from './syncCoordinator'
import { createSyncTransport } from './syncTransport'

export interface SyncContextValue {
  /** Null when Web Locks are unavailable in this browser — sync is disabled rather than run
   * unlocked, per SyncCoordinator's own documented requirement. */
  coordinator: SyncCoordinator | null
  /** Why `coordinator` is null, for display. Undefined when it is not null. */
  unavailableReason: string | undefined
}

const SyncContext = createContext<SyncContextValue | null>(null)

export function SyncProvider({ children }: { children: ReactNode }) {
  const value = useMemo<SyncContextValue>(() => {
    try {
      const locks = createBrowserLockManager()
      const transport = createSyncTransport(authClient)
      return { coordinator: new SyncCoordinator({ repository, transport, locks }), unavailableReason: undefined }
    } catch (error: unknown) {
      return {
        coordinator: null,
        unavailableReason: error instanceof Error ? error.message : 'Sync is unavailable in this browser.',
      }
    }
    // Built once: every dependency here (authClient, repository, the factory functions) is a
    // stable module-level import, not reactive state. The coordinator holds no auth state of
    // its own — authClient's internal access token is what changes as the user signs in, out,
    // or is refreshed, and the transport reads it fresh on every call, so rebuilding on auth
    // changes is unnecessary.
  }, [])

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext)
  if (!ctx) throw new Error('useSync must be used within a SyncProvider.')
  return ctx
}
