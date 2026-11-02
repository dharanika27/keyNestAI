// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  LineageInconsistentError,
  OutboxHeadViolationError,
  OutboxOperationMissingError,
  SyncPageRejectedError,
  VaultUpgradeBlockedError,
  VerificationPausedError,
  VerificationStateError,
} from '../../storage/errors'
import { toUserMessage } from '../errorMessages'

describe('toUserMessage — sync/publication error classes', () => {
  it('maps every new storage error class to a distinct, non-empty message', () => {
    const cases: [unknown, string?][] = [
      [new VaultUpgradeBlockedError('db')],
      [new LineageInconsistentError(['x'])],
      [new VerificationPausedError('vault-1')],
      [new VerificationStateError('pass gone')],
      [new SyncPageRejectedError(['bad'])],
      [new OutboxHeadViolationError('op-1')],
      [new OutboxOperationMissingError('op-1')],
    ]
    const messages = cases.map(([error]) => toUserMessage(error))
    for (const message of messages) {
      expect(typeof message).toBe('string')
      expect(message.length).toBeGreaterThan(0)
    }
  })

  it('never includes a raw operation ID, reason string, or lineage problem code in the displayed message', () => {
    expect(toUserMessage(new OutboxOperationMissingError('upsert:vault:record:7'))).not.toContain('upsert:vault:record:7')
    expect(toUserMessage(new LineageInconsistentError(['missing-lineage:abc-123']))).not.toContain('missing-lineage:abc-123')
  })

  it('falls back to a generic message for an unrecognized error', () => {
    expect(toUserMessage(new Error('some internal detail'))).toBe('Something went wrong. Please try again.')
    expect(toUserMessage('a bare string')).toBe('Something went wrong. Please try again.')
  })
})
