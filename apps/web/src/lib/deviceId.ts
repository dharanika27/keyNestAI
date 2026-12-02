const STORAGE_KEY = 'keynest:deviceId'

/**
 * A stable, random identifier for this browser installation, used only to let the account
 * holder see and independently revoke access from a specific device (Milestone 6.1,
 * services/api's devices table). It is not a secret and not a credential — it proves
 * nothing by itself; the account password (and, for login, device-id resolution server-side)
 * is what actually authorizes anything. It is also not a substitute for the vault master
 * password or vault key, neither of which this module ever touches.
 *
 * Uses crypto.randomUUID() directly rather than @keynest/shared's generateId(): that helper
 * deliberately avoids it for React Native/Hermes compatibility, which does not apply to this
 * web app, and every browser capable of running this app already requires a secure context
 * (Web Locks, crypto.subtle) where crypto.randomUUID is already guaranteed to exist.
 */
export function getOrCreateDeviceId(): string {
  try {
    const existing = window.localStorage.getItem(STORAGE_KEY)
    if (existing) return existing
    const generated = crypto.randomUUID()
    window.localStorage.setItem(STORAGE_KEY, generated)
    return generated
  } catch {
    // Best effort — if localStorage is unavailable (e.g. private-browsing restrictions),
    // fall back to a value that is at least valid for this one request, matching
    // activeVaultPointer.ts's precedent for the same kind of failure. Login/refresh still
    // work; this device simply will not be independently revocable from another session.
    return crypto.randomUUID()
  }
}
