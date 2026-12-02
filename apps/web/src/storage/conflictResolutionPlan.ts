import type { RecordLineageState } from './schema'

/**
 * Pure decision logic for conflict resolution. No I/O, no cryptography. The caller reads
 * current record, tombstone, lineage, and outbox state from storage, builds a
 * `ConflictResolutionContext` from it, and calls `planConflictResolution`. The result is
 * either a refusal (nothing should be written) or a plan describing exactly which writes to
 * perform — the repository then executes that plan inside one atomic transaction with no
 * further decisions of its own.
 *
 * Unlike publication confirmation's digest binding, no hashing is needed here: both sides of
 * every "has this changed" comparison are already in storage (the conflict record's own
 * snapshot, and the record/tombstone currently there), so a direct byte comparison inside the
 * same read is sufficient and simpler.
 */

export type ConflictResolutionStrategy = 'keep-local' | 'keep-remote' | 'keep-both'

export type ConflictResolutionRefusalReason =
  | 'conflict-missing'
  | 'lineage-mismatch'
  | 'stale-local'
  | 'stale-remote'
  | 'has-later-operation'
  | 'remote-unavailable'
  | 'nothing-to-duplicate'

export interface ConflictResolutionContext {
  conflictSource: 'push' | 'pull'
  conflictLocalVersion: number
  conflictLocalCiphertext: Uint8Array | null
  conflictRemoteVersion: number | null
  conflictRemoteCiphertext: Uint8Array | null
  conflictRemoteDeletedAtMs: number | null
  /** The record's lineage state right now, or null if it has none at all. */
  lineageState: RecordLineageState | null
  /** The lineage row's own remoteVersion field (pull conflicts only; monotonic evidence). */
  lineageRemoteVersion: number | null
  /** The record's current live content, or null if no live record exists. */
  liveRecord: { version: number; ciphertext: Uint8Array } | null
  /** The current tombstone's recorded version, or null if there is no tombstone. */
  tombstoneVersion: number | null
  /** Whether any outbox row exists for this record other than the conflict's own rejected
   * or failed baseline (push conflicts only — pull conflicts never have an outbox row at all
   * for an unverified/candidate/diverged record). */
  hasOtherOutboxRows: boolean
  /** Highest remote version recorded by any OTHER unresolved conflict for the same record,
   * or null if there is none. Evidence newer than this conflict's own remote side means that
   * mirroring this conflict's remote content would install stale remote data. */
  otherConflictMaxRemoteVersion?: number | null
}

export type ConflictResolutionPlan =
  | { action: 'apply-remote-mirror'; remoteVersion: number; remoteDeletedAtMs: number | null; remoteCiphertext: Uint8Array | null }
  | { action: 'enqueue-local-update'; newVersion: number }
  | { action: 'enqueue-local-delete'; baseVersion: number }

export interface ConflictResolutionDecision {
  ok: boolean
  reason?: ConflictResolutionRefusalReason
  /** How to make the original record ID reflect the remote's content (keep-remote, keep-both). */
  mirrorPlan?: Extract<ConflictResolutionPlan, { action: 'apply-remote-mirror' }>
  /** How to make the original record ID carry the local content forward (keep-local). */
  localPlan?: Extract<ConflictResolutionPlan, { action: 'enqueue-local-update' | 'enqueue-local-delete' }>
  /** Whether the strategy also needs the local content preserved under a brand-new ID. */
  needsDuplicate?: boolean
}

/** Byte-for-byte comparison, used only where a direct comparison stands in for re-validation. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

/**
 * Whether `state` is a valid starting point for resolving a conflict from `source`.
 *
 * A pull conflict always means the record's lineage was moved to `remoteKnownDiverged` by
 * the same divergence that created the conflict (`applyPullChange`) — there is exactly one
 * valid starting state, unchanged from the original Phase 4 design.
 *
 * A push conflict's record started either as a publication-origin candidate — whose
 * rejection moves it to `publishBlocked` (`applyPublicationOutcome`) — or as an ordinary,
 * already-synced record, whose rejection leaves it `native` (`applyPublicationOutcome`
 * no-ops for anything that isn't publication-origin, by design: native records were never
 * "published" in the first place, so there is no publication state to move them out of).
 * Both are valid starting points for resolving a push-sourced conflict. Nothing else is —
 * in particular, a `native` record with a *pull*-sourced conflict (possible: an unrelated
 * remote change can arrive while a push conflict is still pending on the same record,
 * creating a second, pull-sourced conflict alongside it) is deliberately not accepted here;
 * that is a narrower, separate, already-pre-existing gap, not something this check expands.
 */
function isExpectedLineageState(source: 'push' | 'pull', state: RecordLineageState | null): boolean {
  if (source === 'pull') return state === 'remoteKnownDiverged'
  return state === 'publishBlocked' || state === 'native'
}

export function planConflictResolution(
  strategy: ConflictResolutionStrategy,
  context: ConflictResolutionContext,
): ConflictResolutionDecision {
  if (!isExpectedLineageState(context.conflictSource, context.lineageState)) {
    return { ok: false, reason: 'lineage-mismatch' }
  }
  // A pull conflict's remote side can be superseded by later evidence (the lineage row's own
  // remoteVersion advances on every later divergent pull). A push conflict's remote side is
  // fixed at rejection time, so this check is always trivially satisfied there.
  if (context.conflictSource === 'pull' && context.lineageRemoteVersion !== context.conflictRemoteVersion) {
    return { ok: false, reason: 'stale-remote' }
  }

  if (context.liveRecord !== null) {
    if (context.liveRecord.version !== context.conflictLocalVersion) return { ok: false, reason: 'stale-local' }
    if (context.conflictLocalCiphertext === null || !bytesEqual(context.liveRecord.ciphertext, context.conflictLocalCiphertext)) {
      return { ok: false, reason: 'stale-local' }
    }
  } else if (context.tombstoneVersion !== null) {
    if (context.tombstoneVersion !== context.conflictLocalVersion) return { ok: false, reason: 'stale-local' }
  } else {
    // Neither a live record nor a tombstone exists at all: there is nothing left to resolve
    // this conflict against.
    return { ok: false, reason: 'stale-local' }
  }

  if (context.hasOtherOutboxRows) return { ok: false, reason: 'has-later-operation' }
  if (context.conflictRemoteVersion === null) return { ok: false, reason: 'remote-unavailable' }
  if (strategy === 'keep-both' && context.liveRecord === null) return { ok: false, reason: 'nothing-to-duplicate' }

  if (strategy === 'keep-remote' || strategy === 'keep-both') {
    // Mirroring installs this conflict's remote snapshot as the record's content. If another
    // unresolved conflict already carries newer remote evidence, that would silently install
    // older-than-known remote data. keep-local is unaffected: it proposes remoteVersion + 1,
    // which the server rejects again if the remote has moved on.
    const newer = context.otherConflictMaxRemoteVersion ?? null
    if (newer !== null && newer > context.conflictRemoteVersion) return { ok: false, reason: 'stale-remote' }
    const mirrorPlan: ConflictResolutionPlan = {
      action: 'apply-remote-mirror',
      remoteVersion: context.conflictRemoteVersion,
      remoteDeletedAtMs: context.conflictRemoteDeletedAtMs,
      remoteCiphertext: context.conflictRemoteCiphertext,
    }
    return strategy === 'keep-remote' ? { ok: true, mirrorPlan } : { ok: true, mirrorPlan, needsDuplicate: true }
  }

  // Both sides are deletions: there is nothing to re-propose. A delete based on a tombstone
  // is rejected by the server again, which would loop forever, so adopt the remote tombstone.
  // No content exists on either side, so nothing can be lost.
  if (context.liveRecord === null && context.conflictRemoteDeletedAtMs !== null) {
    return {
      ok: true,
      mirrorPlan: {
        action: 'apply-remote-mirror',
        remoteVersion: context.conflictRemoteVersion,
        remoteDeletedAtMs: context.conflictRemoteDeletedAtMs,
        remoteCiphertext: null,
      },
    }
  }

  const localPlan: ConflictResolutionPlan = context.liveRecord !== null
    ? { action: 'enqueue-local-update', newVersion: context.conflictRemoteVersion + 1 }
    : { action: 'enqueue-local-delete', baseVersion: context.conflictRemoteVersion }
  return { ok: true, localPlan }
}
