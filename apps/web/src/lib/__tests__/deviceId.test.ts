import { describe, expect, it, beforeEach } from 'vitest'
import { getOrCreateDeviceId } from '../deviceId'

const UUIDV4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

beforeEach(() => {
  window.localStorage.clear()
})

describe('getOrCreateDeviceId', () => {
  it('generates a canonical UUIDv4 on first use', () => {
    expect(getOrCreateDeviceId()).toMatch(UUIDV4_RE)
  })

  it('returns the same value on every later call, within and across calls', () => {
    const first = getOrCreateDeviceId()
    expect(getOrCreateDeviceId()).toBe(first)
    expect(getOrCreateDeviceId()).toBe(first)
  })

  it('persists across what a fresh call after a reload would see (a new read of localStorage)', () => {
    const first = getOrCreateDeviceId()
    // Simulates a reload: nothing in memory carries over, only localStorage does.
    expect(window.localStorage.getItem('keynest:deviceId')).toBe(first)
    expect(getOrCreateDeviceId()).toBe(first)
  })
})
