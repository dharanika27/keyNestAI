/**
 * Another open connection (typically an older tab) prevented the database from
 * upgrading. The upgrade is not forced and no data is touched. Close the other
 * KeyNest tabs and reload.
 */
export class VaultUpgradeBlockedError extends Error {
  constructor(dbName: string) {
    super(`Vault database "${dbName}" cannot upgrade while another KeyNest tab is open. Close other tabs and reload.`)
    this.name = 'VaultUpgradeBlockedError'
  }
}

/**
 * A pull page or change failed validation. Nothing from the page was applied,
 * and the checkpoint did not move.
 */
export class SyncPageRejectedError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(`Sync page rejected: ${problems.join('; ')}`)
    this.name = 'SyncPageRejectedError'
    this.problems = problems
  }
}

/**
 * A later operation for a record was asked to become in flight while an earlier
 * operation for the same record is still unresolved. Nothing in the batch is applied.
 */
export class OutboxHeadViolationError extends Error {
  constructor(operationId: string) {
    super(`Operation cannot be sent before an earlier operation for its record is resolved: ${operationId}`)
    this.name = 'OutboxHeadViolationError'
  }
}

/** An outcome or in-flight operation refers to an outbox row that does not exist for this vault. */
export class OutboxOperationMissingError extends Error {
  constructor(operationId: string) {
    super(`Outbox operation not found for this vault: ${operationId}`)
    this.name = 'OutboxOperationMissingError'
  }
}

/**
 * Local lineage disagrees with the records, tombstones, or outbox. Writes that depend on
 * lineage refuse, and verification refuses to start, instead of guessing a state.
 */
export class LineageInconsistentError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(`Record lineage is inconsistent: ${problems.join('; ')}`)
    this.name = 'LineageInconsistentError'
    this.problems = problems
  }
}

/** Normal sync is paused while a verification pass is running or incomplete. */
export class VerificationPausedError extends Error {
  constructor(vaultId: string) {
    super(`Sync is paused for vault ${vaultId} while its verification pass is incomplete`)
    this.name = 'VerificationPausedError'
  }
}

/** A verification operation named a pass that is not the active one for the vault. */
export class VerificationStateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VerificationStateError'
  }
}
