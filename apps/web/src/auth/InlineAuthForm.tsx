import { useState, type FormEvent, type ReactNode } from 'react'
import { ApiError } from '../api/authClient'
import { useAuth } from './authTypes'

function describeSignInFailure(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'This device has been revoked and cannot sign in again. Your encrypted local vault data remains on this device.'
    if (error.status === 401) return 'The email or account password was not accepted.'
    if (error.kind === 'network') return 'Could not reach KeyNest AI. Check your connection and try again.'
  }
  return 'Sign-in could not be completed. Check your connection and try again.'
}

interface InlineAuthFormProps {
  /** Explains why this form exists at this specific call site — the two current call sites
   * (SyncPanel, vault onboarding) need genuinely different copy, so this is required rather
   * than defaulted to one of them. */
  description: ReactNode
}

/**
 * A minimal sign-in/register form for a KeyNest account — separate from, and never
 * substituting for, the vault master password. Shared between the sync panel and the
 * vault-onboarding "join an existing vault" flow, both of which need the same account
 * authentication but explain it differently.
 */
export function InlineAuthForm({ description }: InlineAuthFormProps) {
  const auth = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    auth.clearError()
    try {
      if (mode === 'register') {
        await auth.register(email, password)
      }
      await auth.login(email, password)
    } catch (caught) {
      setError(describeSignInFailure(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <p className="text-sm text-slate-600 dark:text-slate-300">{description}</p>
      {auth.error && !error && <p role="status" className="mt-2 text-sm text-amber-700 dark:text-amber-300">{auth.error}</p>}
      <form onSubmit={(event) => void handleSubmit(event)} className="mt-3 flex flex-col gap-2">
        <label className="text-xs font-medium text-slate-600 dark:text-slate-300" htmlFor="sync-auth-email">Email</label>
        <input
          id="sync-auth-email"
          type="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          className="rounded-md border border-slate-300 px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900"
        />
        <label className="text-xs font-medium text-slate-600 dark:text-slate-300" htmlFor="sync-auth-password">Account password</label>
        <input
          id="sync-auth-password"
          type="password"
          required
          minLength={mode === 'register' ? 12 : undefined}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="rounded-md border border-slate-300 px-3 py-2 text-sm dark:border-slate-600 dark:bg-slate-900"
        />
        {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="mt-1 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
            className="text-xs text-slate-500 underline hover:text-slate-700 dark:text-slate-400"
          >
            {mode === 'login' ? 'Need an account? Create one' : 'Already have an account? Sign in'}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60 dark:bg-slate-100 dark:text-slate-900"
          >
            {busy ? 'Working…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </div>
      </form>
    </div>
  )
}
