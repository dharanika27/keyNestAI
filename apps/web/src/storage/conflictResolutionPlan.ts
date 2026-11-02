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

function expectedLineageState(source: 'push' | 'pull'): RecordLineageState {
  return source === 'push' ? 'publishBlocked' : 'remoteKnownDiverged'
}

export function planConflictResolution(
  strategy: ConflictResolutionStrategy,
  context: ConflictResolutionContext,
): ConflictResolutionDecision {
  if (context.lineageState !== expectedLineageState(context.conflictSource)) {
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
    const mirrorPlan: ConflictResolutionPlan = {
      action: 'apply-remote-mirror',
      remoteVersion: context.conflictRemoteVersion,
      remoteDeletedAtMs: context.conflictRemoteDeletedAtMs,
      remoteCiphertext: context.conflictRemoteCiphertext,
    }
    return strategy === 'keep-remote' ? { ok: true, mirrorPlan } : { ok: true, mirrorPlan, needsDuplicate: true }
  }

  const localPlan: ConflictResolutionPlan = context.liveRecord !== null
    ? { action: 'enqueue-local-update', newVersion: context.conflictRemoteVersion + 1 }
    : { action: 'enqueue-local-delete', baseVersion: context.conflictRemoteVersion }
  return { ok: true, localPlan }
}
