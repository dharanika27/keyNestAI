import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { VaultSession } from '@keynest/shared'
import { IndexedDbVaultRepository } from '../storage/indexedDbRepository'
import { clearActiveVaultId, getActiveVaultId, setActiveVaultId } from '../storage/activeVaultPointer'

export type VaultAppState =
  | { status: 'loading' }
  | { status: 'no-vault' }
  | { status: 'locked'; vaultId: string }
  | { status: 'unlocked'; session: VaultSession }
  | { status: 'error'; message: string }

export interface VaultContextValue {
  state: VaultAppState
  createVault: (password: string) => Promise<void>
  unlock: (password: string) => Promise<void>
  lock: () => void
  /** Clears this device's pointer to the vault without deleting any
   * encrypted data from IndexedDB — see UnlockScreen for the user-facing
   * explanation of what this does and doesn't do. */
  forgetVault: () => void
  /** Re-runs startup initialization after an `'error'` state (e.g. a
   * transient IndexedDB failure) instead of leaving the app stuck. */
  retryInit: () => void
}

const VaultContext = createContext<VaultContextValue | null>(null)

// One repository instance for the app's lifetime; IndexedDB connections are
// cheap to hold open and the repository itself holds no secret state.
// Exported so SyncContext shares this same connection rather than opening a
// second one.
export const repository = new IndexedDbVaultRepository()

const INACTIVITY_POLL_INTERVAL_MS = 5_000
const ACTIVITY_EVENTS = ['mousemove', 'keydown', 'mousedown', 'scroll', 'touchstart'] as const

export function VaultProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<VaultAppState>({ status: 'loading' })
  // Bumped by retryInit() to force the startup-init effect below to run
  // again after an 'error' state, since its own dependency array can't
  // depend on `state` without re-running on every unrelated transition.
  const [initAttempt, setInitAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    async function init() {
      const pointer = getActiveVaultId()
      if (!pointer) {
        if (!cancelled) setState({ status: 'no-vault' })
        return
      }
      let metadata
      try {
        metadata = await repository.getVaultMetadata(pointer)
      } catch (err) {
        // A rejection here (IndexedDB unavailable/blocked, storage quota,
        // private-browsing restrictions, etc.) must not leave the app
        // stuck on an unending loading state with no way forward
        // (CLAUDE.md §14's required error states) — surface it and offer
        // a retry instead.
        if (!cancelled) {
          setState({
            status: 'error',
            message: err instanceof Error ? err.message : 'Could not access local vault storage.',
          })
        }
        return
      }
      if (cancelled) return
      if (!metadata) {
        // Pointer references a vault that no longer exists in this
        // browser's storage (e.g. IndexedDB was cleared independently of
        // localStorage) — fail closed to vault creation rather than
        // getting stuck on an unlock screen that can never succeed.
        clearActiveVaultId()
        setState({ status: 'no-vault' })
        return
      }
      setState({ status: 'locked', vaultId: pointer })
    }
    void init()
    return () => {
      cancelled = true
    }
  }, [initAttempt])

  // Clock-driven inactivity lock: periodic poll (covers "no interaction at
  // all") plus activity listeners that call touch() (covers "actively
  // reading a record without triggering a new vault operation"). Neither
  // path invents a second timeout mechanism — both ultimately rely on
  // VaultSession's own clock-driven checkInactivity()/touch().
  useEffect(() => {
    if (state.status !== 'unlocked') return
    const session = state.session

    function syncIfLocked() {
      if (session.isLocked()) {
        setState({ status: 'locked', vaultId: session.vaultId })
      }
    }

    const interval = window.setInterval(() => {
      session.checkInactivity()
      syncIfLocked()
    }, INACTIVITY_POLL_INTERVAL_MS)

    function onActivity() {
      session.touch()
      syncIfLocked()
    }
    for (const eventName of ACTIVITY_EVENTS) {
      window.addEventListener(eventName, onActivity, { passive: true })
    }

    return () => {
      window.clearInterval(interval)
      for (const eventName of ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, onActivity)
      }
    }
  }, [state])

  const value = useMemo<VaultContextValue>(
    () => ({
      state,
      async createVault(password: string) {
        const session = await VaultSession.create(password, { repository })
        setActiveVaultId(session.vaultId)
        setState({ status: 'unlocked', session })
      },
      async unlock(password: string) {
        if (state.status !== 'locked') {
          throw new Error('unlock() called without a vault pending unlock.')
        }
        const session = await VaultSession.unlock(state.vaultId, password, { repository })
        setState({ status: 'unlocked', session })
      },
      lock() {
        if (state.status !== 'unlocked') return
        state.session.lock()
        setState({ status: 'locked', vaultId: state.session.vaultId })
      },
      forgetVault() {
        clearActiveVaultId()
        setState({ status: 'no-vault' })
      },
      retryInit() {
        setInitAttempt((n) => n + 1)
      },
    }),
    [state],
  )

  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>
}

export function useVault(): VaultContextValue {
  const ctx = useContext(VaultContext)
  if (!ctx) throw new Error('useVault must be used within a VaultProvider.')
  return ctx
}
