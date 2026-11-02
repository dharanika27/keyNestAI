import {
  DEFAULT_PUSH_LIMITS,
  backoffDelayMs,
  classifyPushFailure,
  reducePushResults,
  type PlannedPushBatch,
  type PushLimits,
  type ReductionOutcome,
  type SyncOutboxEntry,
  type SyncWirePullResponse,
} from '@keynest/shared'
import type {
  IndexedDbVaultRepository,
  PublicationCancellationResult,
  PublicationCandidateSnapshotEntry,
  PublicationConfirmationResult,
} from '../storage/indexedDbRepository'
import { SyncPageRejectedError, VerificationStateError } from '../storage/errors'
import { PullTransportError, type SyncFailure, type SyncTransport } from './syncTransport'
import { assessFreshness, type FreshnessResult } from './freshness'

/**
 * Outcome of a publication-confirmation attempt. `locked-elsewhere` and `not-fresh` are
 * refusals that never reach the repository, so no local state changes; `confirmed` and the
 * repository's own `refused` variant are `PublicationConfirmationResult` verbatim.
 */
export type PublicationConfirmationOutcome =
  | { status: 'locked-elsewhere' }
  | { status: 'not-fresh'; reason: FreshnessResult['reason'] }
  | PublicationConfirmationResult

/** Outcome of a publication-cancellation attempt. `locked-elsewhere` never reaches the
 * repository. `cancelled` always carries the repository's per-record results verbatim —
 * cancellation has no further refusal variant; see PublicationCancellationResult. */
export type PublicationCancellationOutcome =
  | { status: 'locked-elsewhere' }
  | ({ status: 'cancelled' } & PublicationCancellationResult)

/** Browser Web Locks API, narrowed to what the coordinator uses. */
export interface LockManager {
  request<T>(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: object | null) => Promise<T>,
  ): Promise<T>
}

/**
 * Lock manager backed by navigator.locks. Sync refuses to run without it: an
 * unlocked run could let two tabs send the same operations at once.
 */
export function createBrowserLockManager(): LockManager {
  if (typeof navigator === 'undefined' || navigator.locks === undefined) {
    throw new Error('Web Locks are unavailable; sync is disabled to prevent concurrent sends.')
  }
  const locks = navigator.locks
  return {
    request: (name, options, callback) => locks.request(name, options, callback),
  }
}

export type SyncStopReason =
  | 'session-required'
  | 'network'
  | 'rate-limited'
  | 'server-error'
  | 'vault-unavailable'
  | 'protocol-violation'
  | 'pull-incomplete'
  | 'payload-invalid'

export interface SyncCounters {
  pulled: number
  acknowledged: number
  rejected: number
  failed: number
  /** Operations returned to pending for a retry at `retryAt`. */
  retryScheduled: number
}

/**
 * Outcome of one bounded verification step.
 * - `complete`: a full scan from zero reached end of stream. Candidates were granted.
 * - `incomplete`: a limit was reached. The pass stays paused and resumes on the next run.
 * - `paused`: a transient failure or an expired session. The pass stays paused.
 * - `aborted`: the pass ended without granting anything. Normal sync resumes.
 */
export type VerificationOutcome = 'complete' | 'incomplete' | 'paused' | 'aborted'

export type SyncRunResult =
  | { status: 'skipped'; reason: 'locked-elsewhere' | 'backing-off' }
  | ({ status: 'completed'; retryAt: number | null } & SyncCounters)
  | ({ status: 'stopped'; reason: SyncStopReason; retryAt: number | null } & SyncCounters)
  | {
      status: 'verification'
      outcome: VerificationOutcome
      reason: string
      passId: number
      pages: number
      changes: number
      retryAt: number | null
    }

/** Bounds for one verification run. A run stops at the first limit reached, and the pass resumes later. */
export interface VerificationLimits {
  maxPagesPerRun: number
  maxChangesPerRun: number
  maxElapsedMsPerRun: number
  /** Changes requested per page. */
  pageLimit: number
}

/** Configurable starting values, as approved. Per vault, per run. */
export const DEFAULT_VERIFICATION_LIMITS: VerificationLimits = {
  maxPagesPerRun: 100,
  maxChangesPerRun: 10_000,
  maxElapsedMsPerRun: 60_000,
  pageLimit: 100,
}

export interface SyncCoordinatorOptions {
  repository: IndexedDbVaultRepository
  transport: SyncTransport
  locks: LockManager
  now?: () => number
  random?: () => number
  pullLimit?: number
  maxPullPages?: number
  maxBatchRounds?: number
  verificationLimits?: Partial<VerificationLimits>
}

function validateLimits(limits: VerificationLimits): VerificationLimits {
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`Verification limit ${name} must be a positive integer`)
    }
  }
  return limits
}

const DEFAULT_PULL_LIMIT = 100
const DEFAULT_MAX_PULL_PAGES = 200
const DEFAULT_MAX_BATCH_ROUNDS = 1000

interface PushStep {
  /** `continue`: the batch resolved; plan again. `split`: retry with smaller batches. `stop`: end the run. */
  kind: 'continue' | 'split' | 'stop'
  reason?: SyncStopReason
}

/** Maps a pull failure to a stop reason, and to a backoff when the failure is transient. */
function pullFailure(failure: SyncFailure): { reason: SyncStopReason; transient: boolean } {
  if (failure === 'network') return { reason: 'network', transient: true }
  if (failure === 401) return { reason: 'session-required', transient: false }
  if (failure === 429) return { reason: 'rate-limited', transient: true }
  if (typeof failure === 'number' && failure >= 500) return { reason: 'server-error', transient: true }
  if (failure === 404) return { reason: 'vault-unavailable', transient: false }
  return { reason: 'protocol-violation', transient: false }
}

/**
 * Serializes sync per vault across tabs and runs one sync cycle: recover, pull, push.
 *
 * Ownership. Every cycle runs while holding the vault's Web Lock, and it does not wait
 * for the lock. A cycle that cannot take the lock is skipped. Because the lock is held,
 * any operation still inFlight belongs to a session that has ended, so recovery is safe.
 *
 * Retries. Transient failures persist a `nextAttemptAt` (or `pullRetryAt`) and the
 * retry is respected on later cycles. Retries reuse operation IDs, so a replay is
 * idempotent on the server.
 *
 * Partial failure. A batch is either resolved from the server's per-operation results
 * or released back to pending. An unexpected exception releases the batch before it
 * propagates, so no operation stays inFlight.
 */
export class SyncCoordinator {
  private readonly repository: IndexedDbVaultRepository
  private readonly transport: SyncTransport
  private readonly locks: LockManager
  private readonly now: () => number
  private readonly random: () => number
  private readonly pullLimit: number
  private readonly maxPullPages: number
  private readonly maxBatchRounds: number
  private readonly verificationLimits: VerificationLimits

  constructor(options: SyncCoordinatorOptions) {
    this.repository = options.repository
    this.transport = options.transport
    this.locks = options.locks
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
    this.pullLimit = options.pullLimit ?? DEFAULT_PULL_LIMIT
    this.maxPullPages = options.maxPullPages ?? DEFAULT_MAX_PULL_PAGES
    this.maxBatchRounds = options.maxBatchRounds ?? DEFAULT_MAX_BATCH_ROUNDS
    this.verificationLimits = validateLimits({ ...DEFAULT_VERIFICATION_LIMITS, ...options.verificationLimits })
  }

  /** Runs one sync cycle for a vault if no other tab holds its lock. */
  syncVault(vaultId: string): Promise<SyncRunResult> {
    return this.locks.request(`keynest-sync:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock === null) return { status: 'skipped', reason: 'locked-elsewhere' }
      return this.runLocked(vaultId)
    })
  }

  /**
   * Starts a verification pass from sequence zero, under the vault lock. Returns null when
   * another tab holds the lock. The start is refused while local lineage is inconsistent.
   */
  startVerification(vaultId: string): Promise<{ passId: number } | null> {
    return this.locks.request(`keynest-sync:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock === null) return null
      const pass = await this.repository.startVerificationPass(vaultId, this.now())
      return { passId: pass.passId }
    })
  }

  /**
   * One bounded verification run. Each page commits its changes, cursor, and counts together,
   * so an interruption resumes from the last committed page. Only a complete scan from zero
   * grants candidates. Every other outcome leaves the candidate set as it was.
   */
  private async runVerification(vaultId: string, passId: number): Promise<SyncRunResult> {
    const limits = this.verificationLimits
    const started = this.now()
    let pages = 0
    let changes = 0
    const finish = (outcome: VerificationOutcome, reason: string, retryAt: number | null = null): SyncRunResult => ({
      status: 'verification',
      outcome,
      reason,
      passId,
      pages,
      changes,
      retryAt,
    })

    for (;;) {
      const pass = (await this.repository.getSyncCheckpoint(vaultId))?.verification
      if (!pass || pass.passId !== passId || (pass.status !== 'running' && pass.status !== 'incomplete')) {
        return finish('aborted', 'pass-no-longer-active')
      }
      if (pages >= limits.maxPagesPerRun) {
        await this.repository.setVerificationIncomplete(vaultId, passId, this.now())
        return finish('incomplete', 'page-limit')
      }
      if (changes >= limits.maxChangesPerRun) {
        await this.repository.setVerificationIncomplete(vaultId, passId, this.now())
        return finish('incomplete', 'change-limit')
      }
      if (this.now() - started >= limits.maxElapsedMsPerRun) {
        await this.repository.setVerificationIncomplete(vaultId, passId, this.now())
        return finish('incomplete', 'time-limit')
      }

      let page: SyncWirePullResponse
      try {
        page = await this.transport.pullPage(vaultId, pass.cursor, limits.pageLimit)
      } catch (error: unknown) {
        // Anything that is not a classified transport failure is unexpected. The pass keeps
        // its last committed cursor and stays running, so the next run resumes from there.
        if (!(error instanceof PullTransportError)) throw error
        const failure = error.failure
        if (failure === 409 || failure === 410) {
          // Cursor ahead of the server, or outside retained history. Never restart silently:
          // a new pass must be started explicitly, so publication stays refused meanwhile.
          await this.repository.abortVerificationPass(vaultId, passId, `cursor-${failure}`, this.now())
          return finish('aborted', `cursor-${failure}`)
        }
        if (failure === 401) return finish('paused', 'session-required')
        if (failure === 'network' || failure === 429 || (typeof failure === 'number' && failure >= 500)) {
          const attempts = (await this.repository.getSyncCheckpoint(vaultId))?.pullAttempts ?? 0
          const retryAt = this.now() + backoffDelayMs(attempts, this.random)
          await this.repository.setPullRetry(vaultId, retryAt, this.now())
          const reason = failure === 'network' ? 'network' : failure === 429 ? 'rate-limited' : 'server-error'
          return finish('paused', reason, retryAt)
        }
        if (failure === 404) {
          // The vault itself is not registered with the server (or belongs to a different
          // account). Distinct from a generic protocol violation, so the UI can point the user
          // at registration instead of a dead-end error.
          await this.repository.abortVerificationPass(vaultId, passId, 'vault-unavailable', this.now())
          return finish('aborted', 'vault-unavailable')
        }
        await this.repository.abortVerificationPass(vaultId, passId, 'protocol-violation', this.now())
        return finish('aborted', 'protocol-violation')
      }

      try {
        const result = await this.repository.applyVerificationPage(vaultId, passId, page, this.now())
        pages += 1
        changes += page.changes.length
        if (result.complete) return finish('complete', 'complete')
      } catch (error: unknown) {
        if (error instanceof SyncPageRejectedError) {
          await this.repository.abortVerificationPass(vaultId, passId, 'payload-invalid', this.now())
          return finish('aborted', 'payload-invalid')
        }
        if (error instanceof VerificationStateError) return finish('aborted', 'pass-no-longer-active')
        throw error
      }
    }
  }

  /**
   * Freshness probe for a completed pass. It pulls one change after the pass's end sequence.
   * It grants nothing. Publication calls it before confirming, and it still does not close the
   * race described in freshness.ts. A probe failure returns not fresh.
   */
  probeFreshness(vaultId: string): Promise<FreshnessResult | null> {
    return this.locks.request(`keynest-sync:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock === null) return null
      return this.probeFreshnessLocked(vaultId)
    })
  }

  /** The probe's actual work, assuming the caller already holds the vault lock. */
  private async probeFreshnessLocked(vaultId: string): Promise<FreshnessResult> {
    const pass = await this.repository.getVerificationState(vaultId)
    if (!pass || pass.status !== 'complete' || pass.endSeq === null || pass.cursor === null) {
      return { fresh: false, reason: 'no-complete-pass' }
    }
    try {
      const probe = await this.transport.pullPage(vaultId, pass.cursor, 1)
      return assessFreshness(probe, pass.endSeq)
    } catch (error: unknown) {
      if (!(error instanceof PullTransportError)) throw error
      return { fresh: false, reason: `probe-${String(error.failure)}` }
    }
  }

  /**
   * Confirms publication of `snapshot` for `vaultId`. Runs entirely under one acquisition of
   * the vault lock, so it cannot interleave with a sync cycle, a verification run, or another
   * confirmation attempt in another tab. The remote freshness probe runs first — after the
   * caller's own confirm action, which is what "freshness" is relative to — and the
   * repository's atomic confirmation (IndexedDbVaultRepository.confirmPublication) runs only
   * if the probe reports fresh. A probe that is not fresh refuses here, before touching any
   * local state.
   *
   * The probe narrows, but does not close, the window between "the user confirmed" and "the
   * baseline operation is actually sent" by a later sync cycle: a remote create landing in
   * that later window is caught by the server's own collision response when the operation is
   * pushed (see IndexedDbVaultRepository.applyPushOutcomes's `reject` handling), never by
   * this method or by the probe. Neither claims to make the server and an IndexedDB
   * transaction atomic — see docs/publication-state-design.md §13.2 and sync/freshness.ts.
   */
  async confirmPublication(
    vaultId: string,
    snapshot: readonly PublicationCandidateSnapshotEntry[],
  ): Promise<PublicationConfirmationOutcome> {
    return this.locks.request(`keynest-sync:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock === null) return { status: 'locked-elsewhere' }
      const freshness = await this.probeFreshnessLocked(vaultId)
      if (!freshness.fresh) return { status: 'not-fresh', reason: freshness.reason }
      return this.repository.confirmPublication(vaultId, snapshot, this.now())
    })
  }

  /**
   * Cancels publication epoch `epoch` for `vaultId`, under the vault lock so it cannot
   * interleave with a sync cycle or a confirmation attempt. Recovers any outbox row left
   * in flight by a crashed previous session first — the same first step every sync cycle
   * already takes in runLocked — so a baseline that was mid-send at the moment of a crash
   * is correctly reported as attempted rather than skipped without a clear reason.
   *
   * No network call is made here: cancelling never-attempted local work needs no server
   * round trip, and a possibly-attempted operation is reconciled later by the ordinary push/
   * pull cycle (its own result or a pull echo), never by this method — see
   * IndexedDbVaultRepository.cancelPublicationEpoch for exactly which rows qualify.
   */
  async cancelPublication(vaultId: string, epoch: number): Promise<PublicationCancellationOutcome> {
    return this.locks.request(`keynest-sync:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock === null) return { status: 'locked-elsewhere' }
      await this.repository.recoverInFlight(vaultId)
      const result = await this.repository.cancelPublicationEpoch(vaultId, epoch, this.now())
      return { status: 'cancelled', ...result }
    })
  }

  private retryAtFn(): (priorAttempts: number) => number {
    return (priorAttempts) => this.now() + backoffDelayMs(priorAttempts, this.random)
  }

  private async runLocked(vaultId: string): Promise<SyncRunResult> {
    const counters: SyncCounters = { pulled: 0, acknowledged: 0, rejected: 0, failed: 0, retryScheduled: 0 }
    const now = this.now()
    await this.repository.recoverInFlight(vaultId)

    const checkpoint = await this.repository.getSyncCheckpoint(vaultId)
    if (checkpoint?.pullRetryAt != null && checkpoint.pullRetryAt > now) {
      return { status: 'skipped', reason: 'backing-off' }
    }
    // A running or incomplete verification pass pauses normal pull and push for the vault.
    // The pause is persisted, so it survives reloads and crashes, and the pass resumes here.
    const pass = checkpoint?.verification
    if (pass && (pass.status === 'running' || pass.status === 'incomplete')) {
      return this.runVerification(vaultId, pass.passId)
    }

    const pull = await this.pullAll(vaultId, counters)
    if (pull.stop !== undefined) return this.stopped(vaultId, pull.stop, counters)

    const push = await this.pushAll(vaultId, counters)
    if (push.stop !== undefined) return this.stopped(vaultId, push.stop, counters)

    return { status: 'completed', ...counters, retryAt: await this.nextRetryAt(vaultId) }
  }

  private async stopped(
    vaultId: string,
    reason: SyncStopReason,
    counters: SyncCounters,
  ): Promise<SyncRunResult> {
    return { status: 'stopped', reason, ...counters, retryAt: await this.nextRetryAt(vaultId) }
  }

  /** Earliest time any work for this vault becomes eligible again, for a scheduler. */
  private async nextRetryAt(vaultId: string): Promise<number | null> {
    const checkpoint = await this.repository.getSyncCheckpoint(vaultId)
    const times = (await this.repository.listOutboxEntries(vaultId))
      .filter((row) => row.state === 'pending' && row.nextAttemptAt !== null)
      .map((row) => row.nextAttemptAt as number)
    if (checkpoint?.pullRetryAt != null) times.push(checkpoint.pullRetryAt)
    return times.length === 0 ? null : Math.min(...times)
  }

  private async pullAll(
    vaultId: string,
    counters: SyncCounters,
  ): Promise<{ stop?: SyncStopReason }> {
    const checkpoint = await this.repository.getSyncCheckpoint(vaultId)
    let cursor = checkpoint?.remoteCursor ?? null
    let cursorReset = false

    for (let pages = 0; pages < this.maxPullPages; pages++) {
      let page: SyncWirePullResponse
      try {
        page = await this.transport.pullPage(vaultId, cursor, this.pullLimit)
      } catch (error: unknown) {
        if (!(error instanceof PullTransportError)) throw error
        // 409 (cursor ahead of the server) or 410 (outside retained history): restart
        // the stream once. Replayed changes are safe because pull decisions skip them.
        if ((error.failure === 409 || error.failure === 410) && cursor !== null && !cursorReset) {
          await this.repository.resetCursor(vaultId, this.now())
          cursor = null
          cursorReset = true
          continue
        }
        const failure = pullFailure(error.failure)
        if (failure.transient) {
          const attempts = (await this.repository.getSyncCheckpoint(vaultId))?.pullAttempts ?? 0
          await this.repository.setPullRetry(vaultId, this.now() + backoffDelayMs(attempts, this.random), this.now())
        }
        return { stop: failure.reason }
      }

      try {
        await this.repository.applyPullPage(vaultId, page, this.now())
      } catch (error: unknown) {
        if (error instanceof SyncPageRejectedError) return { stop: 'payload-invalid' }
        throw error
      }
      counters.pulled += page.changes.length
      if (page.end_of_stream) {
        await this.clearPullRetry(vaultId)
        return {}
      }
      cursor = page.cursor
    }
    return { stop: 'pull-incomplete' }
  }

  private async clearPullRetry(vaultId: string): Promise<void> {
    const checkpoint = await this.repository.getSyncCheckpoint(vaultId)
    if (checkpoint?.pullRetryAt != null || (checkpoint?.pullAttempts ?? 0) > 0) {
      await this.repository.setPullRetry(vaultId, null, this.now())
    }
  }

  private async pushAll(
    vaultId: string,
    counters: SyncCounters,
  ): Promise<{ stop?: SyncStopReason }> {
    let limits: PushLimits = DEFAULT_PUSH_LIMITS
    for (let round = 0; round < this.maxBatchRounds; round++) {
      const plan = await this.repository.planPush(vaultId, limits, this.now())
      const batch = plan.batches[0]
      if (batch === undefined) return {}

      const step = await this.sendBatch(vaultId, batch, counters)
      if (step.kind === 'stop') return { stop: step.reason }
      if (step.kind === 'split') {
        // The server rejected the body size. Halve the operation count and plan again.
        limits = { maxOperations: Math.max(1, Math.floor(batch.entries.length / 2)), maxBodyBytes: limits.maxBodyBytes }
      }
    }
    return { stop: 'protocol-violation' }
  }

  private async sendBatch(
    vaultId: string,
    batch: PlannedPushBatch,
    counters: SyncCounters,
  ): Promise<PushStep> {
    const operationIds = batch.entries.map((entry) => entry.operationId)
    const retryAt = this.retryAtFn()
    await this.repository.markInFlight(vaultId, operationIds)

    try {
      const result = await this.transport.push(vaultId, batch.request)
      if (!result.ok) return await this.handlePushFailure(vaultId, batch.entries, result.failure, counters, retryAt)

      const reduction = reducePushResults(batch.entries, result.body, result.httpStatus)
      if (reduction.violations.length > 0) {
        // The response contradicts the protocol. Nothing from it is applied.
        await this.repository.releaseInFlight(vaultId, operationIds, 'protocol-violation')
        return { kind: 'stop', reason: 'protocol-violation' }
      }
      await this.repository.applyPushOutcomes(vaultId, reduction.outcomes, this.now(), retryAt)
      tally(reduction.outcomes, counters)
      return { kind: 'continue' }
    } catch (error: unknown) {
      // Release the batch so no operation stays inFlight. A release that also fails is
      // reported alongside the original error, so neither is lost.
      try {
        await this.repository.releaseInFlight(vaultId, operationIds, 'interrupted', retryAt)
      } catch (releaseError: unknown) {
        throw new AggregateError([error, releaseError], 'Sync batch failed and in-flight operations could not be released')
      }
      throw error
    }
  }

  private async handlePushFailure(
    vaultId: string,
    entries: readonly SyncOutboxEntry[],
    failure: SyncFailure,
    counters: SyncCounters,
    retryAt: (priorAttempts: number) => number,
  ): Promise<PushStep> {
    const operationIds = entries.map((entry) => entry.operationId)
    if (failure === 'malformed') {
      await this.repository.releaseInFlight(vaultId, operationIds, 'malformed-response')
      return { kind: 'stop', reason: 'protocol-violation' }
    }

    const action = classifyPushFailure(failure, entries.length)
    switch (action.action) {
      case 'results':
        // Unreachable: an ok result never reaches this branch.
        await this.repository.releaseInFlight(vaultId, operationIds, 'unexpected-result')
        return { kind: 'stop', reason: 'protocol-violation' }
      case 'retryWithBackoff': {
        await this.repository.releaseInFlight(vaultId, operationIds, action.reason, retryAt)
        counters.retryScheduled += operationIds.length
        const reason: SyncStopReason = action.reason === 'rate-limited'
          ? 'rate-limited'
          : action.reason === 'server-error' ? 'server-error' : 'network'
        return { kind: 'stop', reason }
      }
      case 'refreshSessionThenRetry':
        await this.repository.releaseInFlight(vaultId, operationIds, 'session-required')
        return { kind: 'stop', reason: 'session-required' }
      case 'splitBatch':
        // Released without a retry time: the operations are re-planned immediately, smaller.
        await this.repository.releaseInFlight(vaultId, operationIds, 'split')
        return { kind: 'split' }
      case 'permanent': {
        if (action.reason === 'vault-not-found') {
          await this.repository.releaseInFlight(vaultId, operationIds, 'vault-not-found')
          return { kind: 'stop', reason: 'vault-unavailable' }
        }
        const [only] = entries
        if (entries.length !== 1 || only === undefined) {
          // A status that is permanent for the whole batch cannot be pinned to one operation.
          await this.repository.releaseInFlight(vaultId, operationIds, action.reason)
          return { kind: 'stop', reason: 'protocol-violation' }
        }
        const outcome: ReductionOutcome = {
          action: 'fail',
          operationId: only.operationId,
          reason: permanentFailureReason(action.reason),
        }
        await this.repository.applyPushOutcomes(vaultId, [outcome], this.now())
        counters.failed += 1
        return { kind: 'continue' }
      }
    }
  }
}

function permanentFailureReason(reason: string): 'request-rejected' | 'operation-exceeds-body-budget' | 'unexpected-status' {
  if (reason === 'operation-exceeds-body-budget') return 'operation-exceeds-body-budget'
  if (reason === 'request-rejected') return 'request-rejected'
  return 'unexpected-status'
}

function tally(outcomes: readonly ReductionOutcome[], counters: SyncCounters): void {
  for (const outcome of outcomes) {
    if (outcome.action === 'acknowledge') counters.acknowledged += 1
    else if (outcome.action === 'reject') counters.rejected += 1
    else if (outcome.action === 'fail') counters.failed += 1
    else counters.retryScheduled += 1
  }
}
