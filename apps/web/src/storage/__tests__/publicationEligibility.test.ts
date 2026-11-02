// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  checkPublicationEligibility,
  type CurrentCandidateState,
  type PublicationCandidateSnapshotEntry,
} from '../publicationEligibility'

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)

function snapshot(overrides: Partial<PublicationCandidateSnapshotEntry> = {}): PublicationCandidateSnapshotEntry {
  return { recordId: 'rec-1', version: 3, ciphertextDigestHex: DIGEST_A, ...overrides }
}

function eligibleState(overrides: Partial<CurrentCandidateState> = {}): CurrentCandidateState {
  return {
    recordId: 'rec-1',
    record: { version: 3, ciphertextDigestHex: DIGEST_A },
    lineageState: 'candidate',
    verifiedPass: 7,
    tombstoned: false,
    hasOutboxRow: false,
    hasUnresolvedConflict: false,
    ...overrides,
  }
}

function mapOf(...states: CurrentCandidateState[]): Map<string, CurrentCandidateState> {
  return new Map(states.map((state) => [state.recordId, state]))
}

describe('checkPublicationEligibility — the matching case', () => {
  it('accepts a candidate whose current state matches the snapshot exactly', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState()), 7)
    expect(result).toEqual({ ok: true, ineligible: [] })
  })

  it('accepts several independently eligible candidates together', () => {
    const snapshots = [
      snapshot({ recordId: 'a' }),
      snapshot({ recordId: 'b', version: 1, ciphertextDigestHex: DIGEST_B }),
    ]
    const states = mapOf(
      eligibleState({ recordId: 'a' }),
      eligibleState({ recordId: 'b', record: { version: 1, ciphertextDigestHex: DIGEST_B } }),
    )
    expect(checkPublicationEligibility(snapshots, states, 7)).toEqual({ ok: true, ineligible: [] })
  })
})

describe('checkPublicationEligibility — a record missing, tombstoned, or recreated', () => {
  it('reports record-missing when there is no live record at all', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ record: null })), 7)
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['record-missing'] }])
  })

  it('reports tombstoned when the record was deleted since the snapshot', () => {
    const result = checkPublicationEligibility(
      [snapshot()],
      mapOf(eligibleState({ record: null, tombstoned: true, lineageState: 'unverified', verifiedPass: null })),
      7,
    )
    expect(result.ok).toBe(false)
    const [entry] = result.ineligible
    expect(entry?.reasons).toEqual(expect.arrayContaining(['record-missing', 'tombstoned', 'not-a-candidate']))
  })

  it('reports both version-changed and ciphertext-changed when the record was edited', () => {
    const result = checkPublicationEligibility(
      [snapshot()],
      mapOf(eligibleState({ record: { version: 4, ciphertextDigestHex: DIGEST_B } })),
      7,
    )
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['version-changed', 'ciphertext-changed'] }])
  })

  it('reports ciphertext-changed alone when the version happens to match but the content does not', () => {
    // A delete-then-recreate cycle can coincidentally land back on the same version with
    // entirely different content. Version equality alone must never be treated as proof.
    const result = checkPublicationEligibility(
      [snapshot({ version: 1 })],
      mapOf(eligibleState({ record: { version: 1, ciphertextDigestHex: DIGEST_B } })),
      7,
    )
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['ciphertext-changed'] }])
  })
})

describe('checkPublicationEligibility — lineage state and verification staleness', () => {
  it('reports not-a-candidate when the lineage state is no longer candidate', () => {
    for (const lineageState of ['native', 'unverified', 'remoteKnown', 'remoteKnownDiverged', 'publishing', 'published', null] as const) {
      const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ lineageState })), 7)
      expect(result.ok).toBe(false)
      expect(result.ineligible[0]?.reasons).toContain('not-a-candidate')
    }
  })

  it('reports stale-verification-pass when the candidate was granted by an older pass', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ verifiedPass: 6 })), 7)
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['stale-verification-pass'] }])
  })

  it('reports stale-verification-pass when no pass has ever completed for the vault', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState()), null)
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['stale-verification-pass'] }])
  })

  it('does not report staleness for a record that already failed not-a-candidate', () => {
    // A row with no lineage at all has no verifiedPass to compare; staleness would be
    // a confusing, redundant reason on top of not-a-candidate.
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ lineageState: null, verifiedPass: null })), 7)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['not-a-candidate'] }])
  })
})

describe('checkPublicationEligibility — unsafe outbox state and unresolved conflicts', () => {
  it('reports has-outbox-row when any outbox row exists for the record', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ hasOutboxRow: true })), 7)
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['has-outbox-row'] }])
  })

  it('reports unresolved-conflict when a conflict is still open for the record', () => {
    const result = checkPublicationEligibility([snapshot()], mapOf(eligibleState({ hasUnresolvedConflict: true })), 7)
    expect(result.ok).toBe(false)
    expect(result.ineligible).toEqual([{ recordId: 'rec-1', reasons: ['unresolved-conflict'] }])
  })
})

describe('checkPublicationEligibility — a record absent from the current-state map', () => {
  it('treats a snapshot entry with no matching current state as fully ineligible', () => {
    const result = checkPublicationEligibility([snapshot()], new Map(), 7)
    expect(result.ok).toBe(false)
    expect(result.ineligible[0]?.reasons).toEqual(expect.arrayContaining(['record-missing', 'not-a-candidate']))
  })
})

describe('checkPublicationEligibility — refuses as a whole, never partially', () => {
  it('rejects the entire batch when only one of several candidates is ineligible', () => {
    const snapshots = [snapshot({ recordId: 'ok' }), snapshot({ recordId: 'stale', version: 9 })]
    const states = mapOf(
      eligibleState({ recordId: 'ok' }),
      eligibleState({ recordId: 'stale' }), // version 3, but the snapshot claims 9
    )
    const result = checkPublicationEligibility(snapshots, states, 7)
    expect(result.ok).toBe(false)
    // The eligible candidate is not silently approved on its own; the caller must see the
    // whole batch failed, with only the actually-ineligible record named.
    expect(result.ineligible).toEqual([{ recordId: 'stale', reasons: ['version-changed'] }])
  })
})
