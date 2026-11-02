import { useCallback, useEffect, useState } from 'react'
import type { ConflictRecord, VaultSession } from '@keynest/shared'
import type { StoredOutboxRow } from '../storage/schema'
import { repository } from '../vault/VaultContext'
import { toUserMessage } from '../lib/errorMessages'

export interface DisplayRecord {
  recordId: string
  /** The record's title, decrypted through the session for display only. Null when the
   * record could not be decrypted (failed integrity check) or no longer exists — never a
   * reason to crash the panel, only to show a placeholder. */
  title: string | null
}

export interface PublishingRecord extends DisplayRecord {
  epoch: number | null
  /** The baseline operation's own outbox state, or null if it could not be found (an
   * inconsistency `checkLineageConsistency` would also report). */
  outboxState: string | null
}

export interface DisplayConflict extends DisplayRecord {
  conflictId: string
  source: ConflictRecord['source']
  reason: string
  localVersion: number
  remoteVersion: number | null
  /** Whether the local side is a live record (true) or only a tombstone (false) — keep-both
   * has nothing to duplicate in the tombstone case. */
  hasLocalRecord: boolean
}

export interface SyncPanelData {
  lastSuccessfulSyncAt: number | null
  remoteCursor: string | null
  pullRetryAt: number | null
  verification: {
    passId: number
    status: 'running' | 'incomplete' | 'complete' | 'aborted'
    pages: number
    changes: number
    abortReason: string | null
  } | null
  /** Whether a running or incomplete pass is pausing normal sync right now. */
  paused: boolean
  candidates: DisplayRecord[]
  publishing: PublishingRecord[]
  conflicts: DisplayConflict[]
  lineageProblems: string[]
}

async function titleFor(session: VaultSession, recordId: string): Promise<string | null> {
  try {
    const record = await session.getRecord(recordId)
    return record.title
  } catch {
    return null
  }
}

function findBaselineOp(outboxRows: readonly StoredOutboxRow[], recordId: string, version: number): StoredOutboxRow | undefined {
  return outboxRows.find((row) => row.recordId === recordId && row.kind === 'upsert' && row.recordVersion === version)
}

/**
 * Reads every piece of sync/verification/publication/conflict state the sync panel displays,
 * straight from IndexedDB (via the shared repository) and, for record titles only, through
 * the given unlocked session. Nothing here is cached beyond this hook's own state: a fresh
 * `refresh()` — called after every action and on mount — always reflects what is actually in
 * storage, including after a reload.
 */
export function useSyncPanelData(vaultId: string, session: VaultSession) {
  const [data, setData] = useState<SyncPanelData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [checkpoint, candidateRows, publishingRows, allConflicts, outboxRows, problems] = await Promise.all([
        repository.getSyncCheckpoint(vaultId),
        repository.listLineageByState(vaultId, 'candidate'),
        repository.listLineageByState(vaultId, 'publishing'),
        repository.getConflictRecords(),
        repository.listOutboxEntries(vaultId),
        repository.checkLineageConsistency(vaultId),
      ])
      const conflictsForVault = allConflicts.filter((conflict) => conflict.vaultId === vaultId)

      const candidates: DisplayRecord[] = await Promise.all(
        candidateRows.map(async (row) => ({ recordId: row.recordId, title: await titleFor(session, row.recordId) })),
      )
      const publishing: PublishingRecord[] = await Promise.all(
        publishingRows.map(async (row) => {
          const op = findBaselineOp(outboxRows, row.recordId, row.publishedVersion ?? 1)
          return {
            recordId: row.recordId,
            title: await titleFor(session, row.recordId),
            epoch: row.epoch,
            outboxState: op?.state ?? null,
          }
        }),
      )
      const conflicts: DisplayConflict[] = await Promise.all(
        conflictsForVault.map(async (conflict) => {
          const record = await repository.getRecord(vaultId, conflict.recordId)
          return {
            recordId: conflict.recordId,
            conflictId: conflict.conflictId,
            source: conflict.source,
            reason: conflict.reason,
            localVersion: conflict.localVersion,
            remoteVersion: conflict.remoteVersion,
            hasLocalRecord: record !== null,
            title: record !== null ? await titleFor(session, conflict.recordId) : null,
          }
        }),
      )

      const pass = checkpoint?.verification ?? null
      setData({
        lastSuccessfulSyncAt: checkpoint?.lastSuccessfulSyncAt ?? null,
        remoteCursor: checkpoint?.remoteCursor ?? null,
        pullRetryAt: checkpoint?.pullRetryAt ?? null,
        verification: pass === null ? null : {
          passId: pass.passId, status: pass.status, pages: pass.pages, changes: pass.changes, abortReason: pass.abortReason,
        },
        paused: pass !== null && (pass.status === 'running' || pass.status === 'incomplete'),
        candidates,
        publishing,
        conflicts,
        lineageProblems: problems,
      })
      setLoadError(null)
    } catch (error: unknown) {
      setLoadError(toUserMessage(error))
    }
  }, [vaultId, session])

  useEffect(() => {
    void refresh()
  }, [refresh])

  return { data, loadError, refresh }
}
