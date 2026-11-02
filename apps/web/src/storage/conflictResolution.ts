import { VaultLockedError, type EncryptedRecordEnvelope, type VaultSession } from '@keynest/shared'
import type { ConflictResolutionResult, IndexedDbVaultRepository } from './indexedDbRepository'
import type { ConflictResolutionStrategy } from './conflictResolutionPlan'

/**
 * Resolves one stored conflict for `vaultId`, requiring `session` to be unlocked. This is
 * the entry point conflict resolution must be driven through — IndexedDbVaultRepository's
 * own `resolveConflict` never checks lock state itself, because storage must not make that
 * decision (its own documented boundary, matching every other security/authorization check
 * in this codebase, which lives in VaultSession, never in the storage layer).
 *
 * For `keep-both`, the local side's current ciphertext is decrypted and re-encrypted under a
 * brand-new record ID by VaultSession.reencryptUnderNewId, entirely before the repository's
 * atomic transaction ever opens. The vault key and the decrypted plaintext exist only for the
 * duration of that call; nothing here persists either one, and the repository's own
 * transaction never touches either.
 *
 * If the conflict or its local record has already disappeared by the time this runs (resolved
 * concurrently, or the record was otherwise removed), `duplicatedEnvelope` is simply left
 * unset — the repository's own re-validation then reports the precise, current reason
 * (`conflict-missing` or `nothing-to-duplicate`) rather than this function guessing it ahead
 * of time from a possibly-already-stale read.
 */
export async function resolveConflict(
  session: VaultSession,
  repository: IndexedDbVaultRepository,
  vaultId: string,
  conflictId: string,
  strategy: ConflictResolutionStrategy,
  now: number,
): Promise<ConflictResolutionResult> {
  if (session.isLocked()) throw new VaultLockedError('Vault is locked.')

  let duplicatedEnvelope: EncryptedRecordEnvelope | undefined
  if (strategy === 'keep-both') {
    const conflict = await repository.getConflict(vaultId, conflictId)
    const localEnvelope = conflict === null ? null : await repository.getRecord(vaultId, conflict.recordId)
    if (localEnvelope !== null) {
      // Re-checked immediately before the only step that touches the vault key or plaintext:
      // `lock()` is a synchronous flag that a concurrent caller could have set during the
      // awaits above.
      if (session.isLocked()) throw new VaultLockedError('Vault was locked while this operation was in progress.')
      duplicatedEnvelope = await session.reencryptUnderNewId(localEnvelope, now)
    }
  }

  if (session.isLocked()) throw new VaultLockedError('Vault was locked while this operation was in progress.')
  return repository.resolveConflict(vaultId, conflictId, strategy, now, duplicatedEnvelope)
}
