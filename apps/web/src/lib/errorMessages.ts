import {
  CryptoError,
  PasswordGeneratorError,
  RecordConflictError,
  RecordIntegrityError,
  RecordNotFoundError,
  VaultLockedError,
  VaultNotFoundError,
  VaultUnlockError,
  VaultValidationError,
} from '@keynest/shared'
import {
  LineageInconsistentError,
  OutboxHeadViolationError,
  OutboxOperationMissingError,
  SyncPageRejectedError,
  VaultUpgradeBlockedError,
  VerificationPausedError,
  VerificationStateError,
} from '../storage/errors'

/**
 * Maps known KeyNest error types to a safe, user-facing message. Every
 * mapped error class is documented (packages/shared/src/vault/errors.ts,
 * apps/web/src/storage/errors.ts) to never interpolate secret field values —
 * only ids, counts, and reasons — so these messages are safe to show
 * directly. Anything else falls back to a generic message rather than
 * displaying a raw error.
 */
export function toUserMessage(error: unknown): string {
  if (error instanceof VaultUnlockError) return 'Incorrect master password.'
  if (error instanceof VaultNotFoundError) return 'This vault could not be found on this device.'
  if (error instanceof VaultLockedError) return 'The vault is locked. Please unlock it and try again.'
  if (error instanceof RecordNotFoundError) return 'That item could not be found — it may have been deleted.'
  if (error instanceof RecordConflictError) {
    return 'This item was changed by another tab or window. Please reload and try again.'
  }
  if (error instanceof RecordIntegrityError) return 'This item failed an integrity check and was not loaded.'
  if (error instanceof VaultValidationError) return error.message
  if (error instanceof PasswordGeneratorError) return error.message
  if (error instanceof CryptoError) return 'A cryptographic operation failed. Please try again.'
  if (error instanceof VaultUpgradeBlockedError) {
    return 'Another open tab is blocking an update to this vault’s storage. Close other KeyNest tabs and reload.'
  }
  if (error instanceof LineageInconsistentError) {
    return 'A local data inconsistency was found, so this action was refused rather than guessed at. See the diagnostics below.'
  }
  if (error instanceof VerificationPausedError) {
    return 'Sync is paused while a verification pass is in progress. Finish or check that pass first.'
  }
  if (error instanceof VerificationStateError) {
    return 'That verification pass is no longer active — it may have completed or been interrupted elsewhere. Refresh to see its current state.'
  }
  if (error instanceof SyncPageRejectedError) {
    return 'The server sent a page of changes this device could not safely apply. Nothing was changed.'
  }
  if (error instanceof OutboxHeadViolationError || error instanceof OutboxOperationMissingError) {
    return 'A local sync queue inconsistency was found, so this action was refused rather than guessed at.'
  }
  return 'Something went wrong. Please try again.'
}
