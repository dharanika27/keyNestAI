/**
 * Decides whether a verification scan is still current, from one probe pull made at the
 * scan's end sequence. The probe asks for changes after `endSeq`, with a limit of one.
 *
 * What this proves: at the moment of the probe, the server had no change after `endSeq`.
 * What it does not prove: anything about changes after the probe. A remote create that lands
 * between the probe and a later publication commit is outside this check. The server
 * decides that case, because a baseline create for an ID the server already holds returns a
 * collision. The collision is stored as a conflict, and nothing is overwritten. IndexedDB
 * transactions cannot make that server-side race atomic, and the design does not claim they do.
 */

export interface FreshnessProbe {
  snapshot_seq: number
  changes: readonly unknown[]
}

export type FreshnessResult =
  | { fresh: true; reason: 'fresh' }
  | { fresh: false; reason: 'changes-after-scan' | 'snapshot-advanced' | 'snapshot-regressed' | 'no-complete-pass' | `probe-${string}` }

export function assessFreshness(probe: FreshnessProbe, endSeq: number): FreshnessResult {
  if (probe.changes.length > 0) return { fresh: false, reason: 'changes-after-scan' }
  if (probe.snapshot_seq > endSeq) return { fresh: false, reason: 'snapshot-advanced' }
  if (probe.snapshot_seq < endSeq) return { fresh: false, reason: 'snapshot-regressed' }
  return { fresh: true, reason: 'fresh' }
}
