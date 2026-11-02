import type { RecordLineageState } from './schema'

/**
 * Pure publication-eligibility check. Binds a confirmation to exactly what the user was
 * shown and approved — record ID, version, lineage state, tombstone absence, and a SHA-256
 * digest of the ciphertext — and refuses the whole confirmation if any one candidate has
 * drifted. There is no partial acceptance: either every candidate in the snapshot is still
 * eligible, or none of them are published (publication-state-design.md §6, D1).
 *
 * This module does no I/O and no cryptography. The caller computes the ciphertext digest
 * (an async, platform-specific operation — see hash.ts) and reads every other field from
 * storage before calling this function, so the check itself is synchronous and exhaustively
 * testable without fake-indexeddb or Web Crypto.
 */

/** What the user confirmed for one candidate, at the moment they clicked confirm. */
export interface PublicationCandidateSnapshotEntry {
  recordId: string
  version: number
  /** Lowercase hex SHA-256 digest of the record's ciphertext at snapshot time. */
  ciphertextDigestHex: string
}

export type CandidateIneligibilityReason =
  | 'record-missing'
  | 'version-changed'
  | 'ciphertext-changed'
  | 'tombstoned'
  | 'not-a-candidate'
  | 'stale-verification-pass'
  | 'has-outbox-row'
  | 'unresolved-conflict'

/** Current local state for one candidate record, read fresh at confirmation time. */
export interface CurrentCandidateState {
  recordId: string
  /** The live record's version and ciphertext digest, or null when no live record exists. */
  record: { version: number; ciphertextDigestHex: string } | null
  /** The record's lineage state, or null when no lineage row exists at all. */
  lineageState: RecordLineageState | null
  verifiedPass: number | null
  tombstoned: boolean
  hasOutboxRow: boolean
  hasUnresolvedConflict: boolean
}

export interface IneligibleCandidate {
  recordId: string
  reasons: readonly CandidateIneligibilityReason[]
}

export interface PublicationEligibilityCheck {
  ok: boolean
  /** Every ineligible candidate, each with every reason it failed. Empty when `ok` is true. */
  ineligible: readonly IneligibleCandidate[]
}

const ABSENT_STATE: CurrentCandidateState = {
  recordId: '',
  record: null,
  lineageState: null,
  verifiedPass: null,
  tombstoned: false,
  hasOutboxRow: false,
  hasUnresolvedConflict: false,
}

/**
 * Checks every candidate in `snapshot` against `current`, keyed by record ID. A candidate
 * absent from `current` is treated as though no record, lineage, or history exists for it.
 * `lastCompletedPassId` is the vault's most recently completed full verification scan; a
 * candidate's `verifiedPass` must equal it, or the candidate is stale.
 */
export function checkPublicationEligibility(
  snapshot: readonly PublicationCandidateSnapshotEntry[],
  current: ReadonlyMap<string, CurrentCandidateState>,
  lastCompletedPassId: number | null,
): PublicationEligibilityCheck {
  const ineligible: IneligibleCandidate[] = []

  for (const entry of snapshot) {
    const state = current.get(entry.recordId) ?? ABSENT_STATE
    const reasons: CandidateIneligibilityReason[] = []

    if (state.record === null) {
      reasons.push('record-missing')
    } else {
      if (state.record.version !== entry.version) reasons.push('version-changed')
      if (state.record.ciphertextDigestHex !== entry.ciphertextDigestHex) reasons.push('ciphertext-changed')
    }
    if (state.tombstoned) reasons.push('tombstoned')
    if (state.lineageState !== 'candidate') {
      reasons.push('not-a-candidate')
    } else if (lastCompletedPassId === null || state.verifiedPass !== lastCompletedPassId) {
      reasons.push('stale-verification-pass')
    }
    if (state.hasOutboxRow) reasons.push('has-outbox-row')
    if (state.hasUnresolvedConflict) reasons.push('unresolved-conflict')

    if (reasons.length > 0) ineligible.push({ recordId: entry.recordId, reasons })
  }

  return { ok: ineligible.length === 0, ineligible }
}
