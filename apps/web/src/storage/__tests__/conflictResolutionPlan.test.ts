// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { bytesEqual, planConflictResolution, type ConflictResolutionContext } from '../conflictResolutionPlan'

const LOCAL_BYTES = new Uint8Array(41).fill(5)
const REMOTE_BYTES = new Uint8Array(41).fill(9)

function pushContext(overrides: Partial<ConflictResolutionContext> = {}): ConflictResolutionContext {
  return {
    conflictSource: 'push',
    conflictLocalVersion: 1,
    conflictLocalCiphertext: LOCAL_BYTES,
    conflictRemoteVersion: 3,
    conflictRemoteCiphertext: REMOTE_BYTES,
    conflictRemoteDeletedAtMs: null,
    lineageState: 'publishBlocked',
    lineageRemoteVersion: null,
    liveRecord: { version: 1, ciphertext: LOCAL_BYTES },
    tombstoneVersion: null,
    hasOtherOutboxRows: false,
    ...overrides,
  }
}

function pullContext(overrides: Partial<ConflictResolutionContext> = {}): ConflictResolutionContext {
  return {
    conflictSource: 'pull',
    conflictLocalVersion: 2,
    conflictLocalCiphertext: LOCAL_BYTES,
    conflictRemoteVersion: 5,
    conflictRemoteCiphertext: REMOTE_BYTES,
    conflictRemoteDeletedAtMs: null,
    lineageState: 'remoteKnownDiverged',
    lineageRemoteVersion: 5,
    liveRecord: { version: 2, ciphertext: LOCAL_BYTES },
    tombstoneVersion: null,
    hasOtherOutboxRows: false,
    ...overrides,
  }
}

describe('bytesEqual', () => {
  it('compares length and every byte', () => {
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false)
    expect(bytesEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(bytesEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true)
  })
})

describe('planConflictResolution — lineage must match the conflict source', () => {
  it('refuses a push conflict whose record is in neither valid starting state (publishBlocked or native)', () => {
    for (const state of ['candidate', 'remoteKnown', 'published', 'publishing', 'remoteKnownDiverged', null] as const) {
      expect(planConflictResolution('keep-local', pushContext({ lineageState: state }))).toEqual({ ok: false, reason: 'lineage-mismatch' })
    }
  })

  it('accepts a push conflict whose record is native — an ordinary, already-synced record a rejection never moves out of native', () => {
    const decision = planConflictResolution('keep-local', pushContext({ lineageState: 'native' }))
    expect(decision.ok).toBe(true)
  })

  it('refuses a pull conflict whose record is no longer remoteKnownDiverged', () => {
    for (const state of ['native', 'candidate', 'remoteKnown', 'published', 'publishing', 'publishBlocked', null] as const) {
      expect(planConflictResolution('keep-remote', pullContext({ lineageState: state }))).toEqual({ ok: false, reason: 'lineage-mismatch' })
    }
  })
})

describe('planConflictResolution — stale remote (pull only)', () => {
  it('refuses when the lineage remoteVersion has advanced past this conflict’s', () => {
    const result = planConflictResolution('keep-remote', pullContext({ lineageRemoteVersion: 6 }))
    expect(result).toEqual({ ok: false, reason: 'stale-remote' })
  })

  it('is never stale-remote for a push conflict, since its remote side is fixed at rejection', () => {
    const result = planConflictResolution('keep-remote', pushContext({ lineageRemoteVersion: 999 }))
    expect(result.ok).toBe(true)
  })
})

describe('planConflictResolution — stale local', () => {
  it('refuses when the live record’s version has changed', () => {
    expect(planConflictResolution('keep-local', pushContext({ liveRecord: { version: 2, ciphertext: LOCAL_BYTES } })))
      .toEqual({ ok: false, reason: 'stale-local' })
  })

  it('refuses when the live record’s ciphertext has changed, even at the same version', () => {
    expect(planConflictResolution('keep-local', pushContext({ liveRecord: { version: 1, ciphertext: new Uint8Array(41).fill(7) } })))
      .toEqual({ ok: false, reason: 'stale-local' })
  })

  it('refuses when the conflict recorded no local ciphertext at all but a live record now exists', () => {
    expect(planConflictResolution('keep-local', pushContext({ conflictLocalCiphertext: null })))
      .toEqual({ ok: false, reason: 'stale-local' })
  })

  it('refuses when the tombstone version has changed', () => {
    const context = pullContext({ liveRecord: null, tombstoneVersion: 3, conflictLocalVersion: 2 })
    expect(planConflictResolution('keep-local', context)).toEqual({ ok: false, reason: 'stale-local' })
  })

  it('refuses when neither a live record nor a tombstone exists at all', () => {
    const context = pullContext({ liveRecord: null, tombstoneVersion: null })
    expect(planConflictResolution('keep-local', context)).toEqual({ ok: false, reason: 'stale-local' })
  })

  it('accepts a tombstoned local side whose version matches exactly', () => {
    const context = pullContext({ liveRecord: null, tombstoneVersion: 2, conflictLocalVersion: 2 })
    expect(planConflictResolution('keep-remote', context).ok).toBe(true)
  })
})

describe('planConflictResolution — unsafe outbox state and remote availability', () => {
  it('refuses when another outbox row exists for the record', () => {
    expect(planConflictResolution('keep-local', pushContext({ hasOtherOutboxRows: true }))).toEqual({ ok: false, reason: 'has-later-operation' })
  })

  it('refuses every strategy when the conflict has no remote version at all', () => {
    for (const strategy of ['keep-local', 'keep-remote', 'keep-both'] as const) {
      expect(planConflictResolution(strategy, pushContext({ conflictRemoteVersion: null }))).toEqual({ ok: false, reason: 'remote-unavailable' })
    }
  })
})

describe('planConflictResolution — newer remote evidence on another conflict', () => {
  it('refuses mirroring strategies but not keep-local, and ignores older or equal evidence', () => {
    const newer = pushContext({ otherConflictMaxRemoteVersion: 4 })
    expect(planConflictResolution('keep-remote', newer)).toEqual({ ok: false, reason: 'stale-remote' })
    expect(planConflictResolution('keep-both', newer)).toEqual({ ok: false, reason: 'stale-remote' })
    expect(planConflictResolution('keep-local', newer).ok).toBe(true)
    expect(planConflictResolution('keep-remote', pushContext({ otherConflictMaxRemoteVersion: 3 })).ok).toBe(true)
    expect(planConflictResolution('keep-remote', pushContext({ otherConflictMaxRemoteVersion: null })).ok).toBe(true)
  })
})

describe('planConflictResolution — keep-both needs local content to duplicate', () => {
  it('refuses when the local side is only a tombstone', () => {
    const context = pullContext({ liveRecord: null, tombstoneVersion: 2, conflictLocalVersion: 2 })
    expect(planConflictResolution('keep-both', context)).toEqual({ ok: false, reason: 'nothing-to-duplicate' })
  })

  it('accepts when a live local record exists', () => {
    const result = planConflictResolution('keep-both', pushContext())
    expect(result.ok).toBe(true)
    expect(result.needsDuplicate).toBe(true)
  })
})

describe('planConflictResolution — successful plans', () => {
  it('keep-remote mirrors the remote upsert under the original ID', () => {
    const result = planConflictResolution('keep-remote', pushContext())
    expect(result).toEqual({
      ok: true,
      mirrorPlan: { action: 'apply-remote-mirror', remoteVersion: 3, remoteDeletedAtMs: null, remoteCiphertext: REMOTE_BYTES },
    })
  })

  it('keep-remote mirrors a remote delete, carrying its deletion time', () => {
    const context = pushContext({ conflictRemoteDeletedAtMs: 5000, conflictRemoteCiphertext: null })
    expect(planConflictResolution('keep-remote', context)).toEqual({
      ok: true,
      mirrorPlan: { action: 'apply-remote-mirror', remoteVersion: 3, remoteDeletedAtMs: 5000, remoteCiphertext: null },
    })
  })

  it('keep-both produces the same mirror plan as keep-remote, plus needsDuplicate', () => {
    const remoteOnly = planConflictResolution('keep-remote', pushContext())
    const both = planConflictResolution('keep-both', pushContext())
    expect(both).toEqual({ ...remoteOnly, needsDuplicate: true })
  })

  it('keep-local enqueues an update based on the remote version when local is a live record', () => {
    expect(planConflictResolution('keep-local', pushContext())).toEqual({
      ok: true,
      localPlan: { action: 'enqueue-local-update', newVersion: 4 },
    })
  })

  it('keep-local enqueues a delete based on the remote version when local is a tombstone and the remote is live', () => {
    const context = pullContext({ liveRecord: null, tombstoneVersion: 2, conflictLocalVersion: 2 })
    expect(planConflictResolution('keep-local', context)).toEqual({
      ok: true,
      localPlan: { action: 'enqueue-local-delete', baseVersion: 5 },
    })
  })

  it('REGRESSION: keep-local when BOTH sides are deletions adopts the remote tombstone instead of re-proposing a delete the server would reject forever', () => {
    const context = pushContext({ liveRecord: null, tombstoneVersion: 1, conflictLocalVersion: 1, conflictRemoteCiphertext: null, conflictRemoteDeletedAtMs: 5000 })
    expect(planConflictResolution('keep-local', context)).toEqual({
      ok: true,
      mirrorPlan: { action: 'apply-remote-mirror', remoteVersion: 3, remoteDeletedAtMs: 5000, remoteCiphertext: null },
    })
  })
})
