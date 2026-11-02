import { useCallback, useEffect, useId, useState, type FormEvent } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { VaultSession } from '@keynest/shared'
import type { ConflictResolutionStrategy } from '../storage/conflictResolutionPlan'
import { resolveConflict } from '../storage/conflictResolution'
import { repository } from '../vault/VaultContext'
import { useAuth } from '../auth/authTypes'
import { authClient } from '../api/authClient'
import { checkVaultRegistered, registerVault, type VaultRegistrationResult } from '../api/vaultsClient'
import { useSync } from '../sync/SyncContext'
import { useSyncPanelData, type DisplayConflict } from '../sync/useSyncPanelData'
import { useOnlineStatus } from '../lib/useOnlineStatus'
import { toUserMessage } from '../lib/errorMessages'
import { ConfirmDialog } from './ConfirmDialog'

interface SyncPanelProps {
  session: VaultSession
  open: boolean
  onClose: () => void
}

type Registration = 'checking' | 'registered' | 'not-registered' | 'owned-elsewhere' | 'unknown'
type PendingResolution = { conflict: DisplayConflict; strategy: ConflictResolutionStrategy }

/**
 * Translates the internal reason codes carried by SyncCoordinator's verification/publication
 * results (SyncStopReason, VerificationOutcome's `reason`, FreshnessResult['reason'], and
 * PublicationRefusalReason) into text a user can act on. None of these codes are secret —
 * they describe sync/server state, never vault content — but showing them verbatim (e.g.
 * "Verification stopped: protocol-violation.") is not actionable. Anything unrecognized
 * (a future code this map has not been updated for) still gets a safe, generic message
 * instead of leaking the raw code.
 */
const SYNC_REASON_TEXT: Record<string, string> = {
  'vault-unavailable': 'this vault is not registered with the server yet — register it above, then try again',
  'session-required': 'your session expired — sign in again, then try again',
  network: 'the server could not be reached — check your connection and try again',
  'rate-limited': 'too many attempts in a short time — wait a moment and try again',
  'server-error': 'the server had a problem — try again shortly',
  'protocol-violation': 'the server sent something this app could not understand',
  'payload-invalid': 'the server sent data this device could not safely apply — nothing was changed',
  'pass-no-longer-active': 'this verification pass is no longer active — it may have finished or been interrupted elsewhere',
  'cursor-409': 'the server’s history has moved on — a new verification pass will be needed',
  'cursor-410': 'too much has changed since the last check — a new verification pass will be needed',
  'changes-after-scan': 'the server has new changes since the last scan',
  'snapshot-advanced': 'the server’s history has moved on since the last scan',
  'snapshot-regressed': 'the server’s history looks older than the last scan — this is unexpected',
  'no-complete-pass': 'no completed verification scan is on record',
  'empty-snapshot': 'nothing was selected to publish',
  'duplicate-record-id': 'the same item was listed more than once',
  'verification-paused': 'a verification pass is in progress and must finish first',
  'no-completed-verification': 'a verification scan has not completed yet',
  'epoch-already-active': 'a publication is already in progress for this vault',
  'changed-before-commit': 'one or more selected items changed right before the server accepted them',
  'lineage-mismatch': 'this item’s sync state changed since the conflict was listed',
  'stale-remote': 'the server has newer evidence for this item since the conflict was listed',
  'stale-local': 'this item changed locally since the conflict was listed',
  'has-later-operation': 'this item still has a local change waiting to sync — finish or cancel that first',
  'remote-unavailable': 'the server’s version of this item is not available',
  'nothing-to-duplicate': 'there is no local copy left to keep as a separate item',
}

function describeSyncReason(reason: string): string {
  if (reason.startsWith('probe-')) return 'a freshness check with the server failed'
  return SYNC_REASON_TEXT[reason] ?? 'something unexpected happened on the sync server side'
}

/**
 * Marks an error whose message is already a vetted, user-safe string — built here from a
 * static string literal, or from an ApiError's server-provided `detail` (already sanitized
 * server-side, never a stack trace or secret). `runAction` shows this message as-is instead
 * of running it through `toUserMessage`, which exists to sanitize *unexpected* thrown errors
 * (repository/crypto exceptions) and would otherwise collapse these known-safe, already
 * specific messages into its generic fallback.
 */
class SafeActionError extends Error {}

/**
 * The vault sync, verification, publication, and conflict-resolution control panel. Every
 * network-dependent action (verification, publication confirmation, cancellation) requires
 * being signed in, online, and that `useSync()`'s coordinator is available (Web Locks
 * supported in this browser). Conflict review and all three resolution strategies need none
 * of that — they are purely local, so they stay available offline, and are gated only on the
 * vault being unlocked, which this panel already requires simply to exist (it is only ever
 * mounted with a real, unlocked `session`).
 */
export function SyncPanel({ session, open, onClose }: SyncPanelProps) {
  const auth = useAuth()
  const { coordinator, unavailableReason } = useSync()
  const online = useOnlineStatus()
  const { data, loadError, refresh } = useSyncPanelData(session.vaultId, session)

  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [registration, setRegistration] = useState<Registration>('unknown')
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [confirmingPublish, setConfirmingPublish] = useState(false)
  const [confirmingCancel, setConfirmingCancel] = useState<number | null>(null)
  const [pendingResolution, setPendingResolution] = useState<PendingResolution | null>(null)

  const titleId = useId()
  const canUseNetwork = auth.status === 'authenticated' && online && coordinator !== null

  const checkRegistration = useCallback(async () => {
    if (auth.status !== 'authenticated') {
      setRegistration('unknown')
      return
    }
    setRegistration('checking')
    const metadata = await repository.getVaultMetadata(session.vaultId)
    if (!metadata) {
      setRegistration('unknown')
      return
    }
    const result = await checkVaultRegistered(authClient, session.vaultId)
    setRegistration(result === true ? 'registered' : result === false ? 'not-registered' : 'unknown')
  }, [auth.status, session.vaultId])

  useEffect(() => {
    if (open) void checkRegistration()
  }, [open, checkRegistration])

  // This panel is mounted for the lifetime of the dashboard, not just while open, so the
  // data hook's one-time mount fetch would otherwise show whatever existed before the panel
  // was ever opened. Re-fetch every time it is opened so it reflects current storage.
  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  // Clear transient action feedback whenever the panel is reopened, so a stale success or
  // error from a previous visit never lingers.
  useEffect(() => {
    if (open) {
      setActionError(null)
      setActionNotice(null)
    }
  }, [open])

  async function runAction(label: string, action: () => Promise<string>) {
    if (busyAction !== null) return
    setBusyAction(label)
    setActionError(null)
    setActionNotice(null)
    try {
      const notice = await action()
      setActionNotice(notice)
    } catch (error: unknown) {
      setActionError(error instanceof SafeActionError ? error.message : toUserMessage(error))
    } finally {
      setBusyAction(null)
      await refresh()
    }
  }

  function handleRegister() {
    void runAction('register', async () => {
      const metadata = await repository.getVaultMetadata(session.vaultId)
      if (!metadata) throw new SafeActionError('This vault’s metadata could not be read.')
      const result: VaultRegistrationResult = await registerVault(authClient, metadata)
      if (result.status === 'registered') {
        setRegistration('registered')
        return 'This vault is now registered for sync.'
      }
      if (result.status === 'already-registered') {
        setRegistration('registered')
        return 'This vault was already registered for sync.'
      }
      if (result.status === 'owned-elsewhere') {
        setRegistration('owned-elsewhere')
        throw new SafeActionError('This vault ID is already associated with a different account. Sync cannot be enabled for it.')
      }
      throw new SafeActionError(result.message)
    })
  }

  function handleRunVerification() {
    if (!coordinator) return
    void runAction('verify', async () => {
      const started = await coordinator.startVerification(session.vaultId)
      if (started === null) return 'Another tab is currently syncing this vault. Try again shortly.'
      const result = await coordinator.syncVault(session.vaultId)
      if (result.status !== 'verification') return 'Verification did not run this time. Try again.'
      if (result.outcome === 'complete') return 'Verification finished: eligible records are now ready to review for publication.'
      if (result.outcome === 'incomplete') return `Verification is still in progress (${result.pages} page(s), ${result.changes} change(s) so far). Run it again to continue.`
      if (result.outcome === 'paused') return `Verification paused: ${describeSyncReason(result.reason)}. It will resume on the next run.`
      return `Verification stopped: ${describeSyncReason(result.reason)}.`
    })
  }

  function handleConfirmPublish() {
    if (!coordinator) return
    setConfirmingPublish(false)
    void runAction('publish', async () => {
      const recordIds = [...selected]
      const snapshot = await repository.buildPublicationSnapshot(session.vaultId, recordIds)
      const outcome = await coordinator.confirmPublication(session.vaultId, snapshot)
      setSelected(new Set())
      if (outcome.status === 'locked-elsewhere') return 'Another tab is currently syncing this vault. Try again shortly.'
      if (outcome.status === 'not-fresh') return `Publication was not confirmed: ${describeSyncReason(outcome.reason)}. Run verification again.`
      if (outcome.status === 'confirmed') return `${outcome.recordIds.length} record(s) are now publishing.`
      if (outcome.reason === 'ineligible-candidates') {
        return 'Publication was refused: one or more selected records changed since they were listed. Refresh and try again.'
      }
      return `Publication was refused: ${describeSyncReason(outcome.reason)}.`
    })
  }

  function handleConfirmCancel(epoch: number) {
    if (!coordinator) return
    setConfirmingCancel(null)
    void runAction('cancel', async () => {
      const outcome = await coordinator.cancelPublication(session.vaultId, epoch)
      if (outcome.status === 'locked-elsewhere') return 'Another tab is currently syncing this vault. Try again shortly.'
      const reverted = outcome.records.filter((record) => record.outcome === 'reverted').length
      const left = outcome.records.filter((record) => record.outcome === 'left-publishing')
      if (outcome.records.length === 0) return 'Nothing left to cancel — this publication already finished.'
      if (left.length === 0) return `Cancelled: ${reverted} record(s) returned to local-only.`
      return `${reverted} record(s) returned to local-only; ${left.length} already reached the server and will finish normally.`
    })
  }

  function handleConfirmResolution() {
    const pending = pendingResolution
    if (!pending) return
    setPendingResolution(null)
    void runAction('resolve', async () => {
      const result = await resolveConflict(session, repository, session.vaultId, pending.conflict.conflictId, pending.strategy, Date.now())
      if (result.status === 'resolved') {
        return result.newRecordId
          ? 'Resolved: both versions were kept, the second as a new item.'
          : 'Resolved.'
      }
      if (result.reason === 'conflict-missing') return 'This conflict was already resolved.'
      return `Could not resolve: ${describeSyncReason(result.reason)}.`
    })
  }

  function handleSignOut() {
    void runAction('sign-out', async () => {
      await auth.logout()
      // Clear everything tied to the account that just signed out, not just the auth state
      // itself — registration status is re-checked on the next open (via checkRegistration's
      // own auth.status dependency), but this panel stays mounted across sign-outs, so any
      // pending confirmation or selection from this session should not linger for whoever
      // (the same person, or someone else sharing this device) signs in next.
      setSelected(new Set())
      setConfirmingPublish(false)
      setConfirmingCancel(null)
      setPendingResolution(null)
      return 'Signed out.'
    })
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/50" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 flex max-h-[85vh] w-[92vw] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white p-6 shadow-xl dark:bg-slate-800"
          aria-labelledby={titleId}
        >
          <div className="flex items-start justify-between gap-4">
            <Dialog.Title id={titleId} className="text-lg font-semibold">
              Sync &amp; publication
            </Dialog.Title>
            <Dialog.Close className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 dark:border-slate-600 dark:hover:bg-slate-700">
              Close
            </Dialog.Close>
          </div>
          <Dialog.Description className="sr-only">
            Review and manage synchronization, publication, and conflicts for this vault.
          </Dialog.Description>

          <div className="mt-4 flex-1 overflow-y-auto pr-1">
            {!online && (
              <p role="status" className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                This device appears to be offline. Conflict review and resolution still work; sync and publication need a connection.
              </p>
            )}
            {unavailableReason && (
              <p role="alert" className="mb-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
                Sync is unavailable in this browser: {unavailableReason}
              </p>
            )}

            {actionNotice && (
              <p role="status" className="mb-3 rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
                {actionNotice}
              </p>
            )}
            {actionError && (
              <p role="alert" className="mb-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
                {actionError}
              </p>
            )}
            {loadError && (
              <p role="alert" className="mb-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
                {loadError}
              </p>
            )}

            {auth.status !== 'authenticated' ? (
              <InlineAuthForm />
            ) : (
              <>
                <div className="mb-2 flex items-center justify-between gap-2 text-sm text-slate-600 dark:text-slate-300">
                  <span>Signed in{auth.user ? ` as ${auth.user.email}` : ''}.</span>
                  <button
                    type="button"
                    onClick={handleSignOut}
                    disabled={busyAction !== null}
                    className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
                  >
                    {busyAction === 'sign-out' ? 'Signing out…' : 'Sign out'}
                  </button>
                </div>
                <RegistrationSection
                  registration={registration}
                  busy={busyAction === 'register'}
                  onRegister={handleRegister}
                />
              </>
            )}

            {data === null && !loadError && (
              <p className="mt-4 text-sm text-slate-500" aria-live="polite">
                Loading sync status…
              </p>
            )}

            {data && (
              <>
                {data.lineageProblems.length > 0 && (
                  <DiagnosticsSection problems={data.lineageProblems} />
                )}

                <VerificationSection
                  verification={data.verification}
                  paused={data.paused}
                  lastSuccessfulSyncAt={data.lastSuccessfulSyncAt}
                  canRun={canUseNetwork}
                  busy={busyAction === 'verify'}
                  onRun={handleRunVerification}
                />

                <CandidatesSection
                  candidates={data.candidates}
                  selected={selected}
                  onToggle={(id) => setSelected((current) => {
                    const next = new Set(current)
                    if (next.has(id)) next.delete(id); else next.add(id)
                    return next
                  })}
                  onSelectAll={() => setSelected(new Set(data.candidates.map((candidate) => candidate.recordId)))}
                  onSelectNone={() => setSelected(new Set())}
                  canPublish={canUseNetwork}
                  busy={busyAction === 'publish'}
                  onRequestPublish={() => setConfirmingPublish(true)}
                />

                <PublishingSection
                  publishing={data.publishing}
                  canCancel={canUseNetwork}
                  busy={busyAction === 'cancel'}
                  onRequestCancel={(epoch) => setConfirmingCancel(epoch)}
                />

                <ConflictsSection
                  conflicts={data.conflicts}
                  busy={busyAction === 'resolve'}
                  onRequestResolution={(conflict, strategy) => setPendingResolution({ conflict, strategy })}
                />
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>

      <ConfirmDialog
        open={confirmingPublish}
        title="Publish selected records?"
        description={`${selected.size} record(s) will be encrypted and sent to the server. The server will be able to see each record’s ID, size, and timestamps — never its contents. This cannot be undone once the server accepts it, though you can cancel before it finishes sending.`}
        confirmLabel="Publish"
        onConfirm={handleConfirmPublish}
        onCancel={() => setConfirmingPublish(false)}
      />
      <ConfirmDialog
        open={confirmingCancel !== null}
        title="Cancel this publication?"
        description="Records that have not yet reached the server will return to local-only. Records already sent cannot be recalled and will finish normally."
        confirmLabel="Cancel publication"
        destructive
        onConfirm={() => { if (confirmingCancel !== null) handleConfirmCancel(confirmingCancel) }}
        onCancel={() => setConfirmingCancel(null)}
      />
      <ConfirmDialog
        open={pendingResolution !== null}
        title={pendingResolution ? resolutionTitle(pendingResolution.strategy) : ''}
        description={pendingResolution ? resolutionDescription(pendingResolution.strategy) : ''}
        confirmLabel="Resolve"
        destructive={pendingResolution?.strategy !== 'keep-both'}
        onConfirm={handleConfirmResolution}
        onCancel={() => setPendingResolution(null)}
      />
    </Dialog.Root>
  )
}

function resolutionTitle(strategy: ConflictResolutionStrategy): string {
  if (strategy === 'keep-local') return 'Keep your local version?'
  if (strategy === 'keep-remote') return 'Keep the server’s version?'
  return 'Keep both versions?'
}

function resolutionDescription(strategy: ConflictResolutionStrategy): string {
  if (strategy === 'keep-local') return 'Your local content will be proposed to the server as the new version for this item, replacing what the server currently has.'
  if (strategy === 'keep-remote') return 'The server’s content will replace what is stored locally for this item.'
  return 'The server’s content stays as-is, and your local content is kept as a new, separate item.'
}

function InlineAuthForm() {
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
    try {
      if (mode === 'register') {
        await auth.register(email, password)
      }
      await auth.login(email, password)
    } catch {
      setError(auth.error ?? 'Sign-in failed. Check your details and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <p className="text-sm text-slate-600 dark:text-slate-300">
        Sync and publication require a KeyNest account, separate from your master password. Your master password and vault
        key are never sent anywhere.
      </p>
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

function RegistrationSection({
  registration, busy, onRegister,
}: { registration: Registration; busy: boolean; onRegister: () => void }) {
  return (
    <div className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h2 className="text-sm font-semibold">Vault registration</h2>
      {registration === 'checking' && <p className="mt-1 text-sm text-slate-500" aria-live="polite">Checking…</p>}
      {registration === 'registered' && <p className="mt-1 text-sm text-emerald-700 dark:text-emerald-400">This vault is registered for sync.</p>}
      {registration === 'owned-elsewhere' && (
        <p role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
          This vault ID is already associated with a different account. Sync cannot be enabled.
        </p>
      )}
      {(registration === 'not-registered' || registration === 'unknown') && (
        <>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
            {registration === 'unknown'
              ? 'Registration status could not be checked. You can still try registering.'
              : 'This vault is not yet registered for sync.'}
          </p>
          <button
            type="button"
            onClick={onRegister}
            disabled={busy}
            className="mt-2 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
          >
            {busy ? 'Registering…' : 'Register this vault for sync'}
          </button>
        </>
      )}
    </div>
  )
}

function VerificationSection({
  verification, paused, lastSuccessfulSyncAt, canRun, busy, onRun,
}: {
  verification: { passId: number; status: string; pages: number; changes: number; abortReason: string | null } | null
  paused: boolean
  lastSuccessfulSyncAt: number | null
  canRun: boolean
  busy: boolean
  onRun: () => void
}) {
  return (
    <section className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h2 className="text-sm font-semibold">Verification &amp; sync status</h2>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
        Last successful sync: {lastSuccessfulSyncAt === null ? 'never' : new Date(lastSuccessfulSyncAt).toLocaleString()}
      </p>
      {paused && (
        <p role="status" className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
          Normal sync is paused while verification is {verification?.status}.
        </p>
      )}
      {verification && (
        <p className="mt-2 text-sm text-slate-600 dark:text-slate-300">
          Pass #{verification.passId}: {verification.status} — {verification.pages} page(s), {verification.changes} change(s) scanned so far.
          {verification.abortReason && ` (${describeSyncReason(verification.abortReason)})`}
        </p>
      )}
      <button
        type="button"
        onClick={onRun}
        disabled={!canRun || busy}
        className="mt-2 rounded-md border border-slate-300 px-3 py-2 text-sm hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
      >
        {busy ? 'Running…' : verification?.status === 'incomplete' ? 'Continue verification' : 'Run verification'}
      </button>
      {!canRun && <p className="mt-1 text-xs text-slate-500">Sign in and go online to run verification.</p>}
    </section>
  )
}

function CandidatesSection({
  candidates, selected, onToggle, onSelectAll, onSelectNone, canPublish, busy, onRequestPublish,
}: {
  candidates: readonly { recordId: string; title: string | null }[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
  onSelectAll: () => void
  onSelectNone: () => void
  canPublish: boolean
  busy: boolean
  onRequestPublish: () => void
}) {
  if (candidates.length === 0) return null
  return (
    <section className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h2 className="text-sm font-semibold">Eligible for publication ({candidates.length})</h2>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
        These items predate sync and were confirmed, by a full verification scan, to not already exist on the server.
        Nothing is published automatically.
      </p>
      <ul className="mt-2 flex flex-col gap-1">
        {candidates.map((candidate) => (
          <li key={candidate.recordId} className="flex items-center gap-2">
            <input
              type="checkbox"
              id={`candidate-${candidate.recordId}`}
              checked={selected.has(candidate.recordId)}
              onChange={() => onToggle(candidate.recordId)}
            />
            <label htmlFor={`candidate-${candidate.recordId}`} className="text-sm">
              {candidate.title ?? '(item could not be decrypted)'}
            </label>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={onSelectAll} className="text-xs text-slate-500 underline hover:text-slate-700 dark:text-slate-400">Select all</button>
        <button type="button" onClick={onSelectNone} className="text-xs text-slate-500 underline hover:text-slate-700 dark:text-slate-400">Select none</button>
      </div>
      <button
        type="button"
        onClick={onRequestPublish}
        disabled={!canPublish || busy || selected.size === 0}
        className="mt-2 rounded-md bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-60 dark:bg-slate-100 dark:text-slate-900"
      >
        {busy ? 'Publishing…' : `Publish selected (${selected.size})`}
      </button>
    </section>
  )
}

function PublishingSection({
  publishing, canCancel, busy, onRequestCancel,
}: {
  publishing: readonly { recordId: string; title: string | null; epoch: number | null; outboxState: string | null }[]
  canCancel: boolean
  busy: boolean
  onRequestCancel: (epoch: number) => void
}) {
  if (publishing.length === 0) return null
  const epoch = publishing[0]?.epoch ?? null
  return (
    <section className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h2 className="text-sm font-semibold">Publishing ({publishing.length})</h2>
      <ul className="mt-2 flex flex-col gap-1 text-sm">
        {publishing.map((row) => (
          <li key={row.recordId}>
            {row.title ?? '(item could not be decrypted)'} — {row.outboxState ?? 'unknown status'}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => { if (epoch !== null) onRequestCancel(epoch) }}
        disabled={!canCancel || busy || epoch === null}
        className="mt-2 rounded-md border border-red-300 px-3 py-2 text-sm text-red-600 hover:bg-red-50 disabled:opacity-60 dark:border-red-700 dark:text-red-400 dark:hover:bg-red-950"
      >
        {busy ? 'Cancelling…' : 'Cancel publication'}
      </button>
    </section>
  )
}

function ConflictsSection({
  conflicts, busy, onRequestResolution,
}: {
  conflicts: readonly DisplayConflict[]
  busy: boolean
  onRequestResolution: (conflict: DisplayConflict, strategy: ConflictResolutionStrategy) => void
}) {
  if (conflicts.length === 0) return null
  return (
    <section className="mb-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <h2 className="text-sm font-semibold">Conflicts ({conflicts.length})</h2>
      <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">
        These resolve now, locally — no network connection is needed.
      </p>
      <ul className="mt-2 flex flex-col gap-3">
        {conflicts.map((conflict) => (
          <li key={conflict.conflictId} className="rounded-md border border-slate-200 p-3 dark:border-slate-700">
            <p className="text-sm font-medium">{conflict.title ?? (conflict.hasLocalRecord ? '(item could not be decrypted)' : '(deleted locally)')}</p>
            <p className="text-xs text-slate-500">
              {conflict.source === 'push' ? 'Publication was rejected by the server' : 'The server has a different version'} ({conflict.reason})
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onRequestResolution(conflict, 'keep-local')}
                disabled={busy}
                className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
              >
                Keep local
              </button>
              <button
                type="button"
                onClick={() => onRequestResolution(conflict, 'keep-remote')}
                disabled={busy}
                className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
              >
                Keep remote
              </button>
              <button
                type="button"
                onClick={() => onRequestResolution(conflict, 'keep-both')}
                disabled={busy || !conflict.hasLocalRecord}
                className="rounded-md border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-60 dark:border-slate-600 dark:hover:bg-slate-700"
                title={conflict.hasLocalRecord ? undefined : 'Nothing local to keep — the local item was deleted'}
              >
                Keep both
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function DiagnosticsSection({ problems }: { problems: readonly string[] }) {
  return (
    <section className="mb-4 rounded-md bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950 dark:text-amber-200">
      <h2 className="text-sm font-semibold">Local data issue detected</h2>
      <p className="mt-1">Some operations are refused until this is resolved, rather than guessed at:</p>
      <ul className="mt-1 list-inside list-disc">
        {problems.map((problem) => <li key={problem}>{problem}</li>)}
      </ul>
    </section>
  )
}
