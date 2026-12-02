import { decodeBase64, encodeBase64, type VaultMetadataRecord } from '@keynest/shared'
import { ApiError, type AuthClient } from './authClient'

/**
 * Request/response shapes for `POST /api/v1/vaults`, matching
 * `services/api/app/api/vaults.py`'s `CreateVaultRequest`/`VaultResponse` exactly (verified
 * against the current server source, not assumed). Field names are snake_case to match the
 * wire format; everything here is already the metadata the design treats as visible to the
 * server (docs/crypto-design.md) — never a plaintext secret, never the master password or
 * vault key in unwrapped form.
 */
interface CreateVaultRequest {
  id: string
  format_version: 1
  kdf_salt_b64: string
  kdf_tier: 'desktop_moderate' | 'mobile_constrained'
  wrapped_vault_key_b64: string
  created_at_ms: number
}

interface VaultResponse {
  id: string
  format_version: 1
  kdf_salt_b64: string
  kdf_tier: 'desktop_moderate' | 'mobile_constrained'
  wrapped_vault_key_b64: string
  created_at_ms: number
}

export type VaultRegistrationResult =
  | { status: 'registered' }
  | { status: 'already-registered' }
  | { status: 'owned-elsewhere' }
  | { status: 'failed'; message: string }

/**
 * Matches `services/api/app/api/vaults.py`'s `VaultDiscoveryResponse` exactly (verified
 * against the current server source). Deliberately excludes `kdf_salt_b64` and
 * `wrapped_vault_key_b64` — the server already minimizes what a bulk listing discloses;
 * those fields are fetched only for one specific vault, once chosen, via `fetchVaultMetadata`.
 */
interface VaultDiscoveryWireEntry {
  id: string
  format_version: 1
  kdf_tier: 'desktop_moderate' | 'mobile_constrained'
  created_at_ms: number
}

export interface VaultDiscoveryEntry {
  vaultId: string
  kdfTier: 'desktop_moderate' | 'mobile_constrained'
  createdAt: number
}

function toCreateRequest(metadata: VaultMetadataRecord): CreateVaultRequest {
  return {
    id: metadata.vaultId,
    format_version: 1,
    kdf_salt_b64: encodeBase64(metadata.kdfSalt),
    kdf_tier: metadata.kdfTier,
    wrapped_vault_key_b64: encodeBase64(metadata.wrappedVaultKey),
    created_at_ms: metadata.createdAt,
  }
}

/**
 * Registers `metadata`'s vault with the server, an explicit, user-triggered action — never
 * called automatically on login or unlock. Idempotent: a vault this account already
 * registered returns `already-registered`, not an error, matching the server's own 409
 * ("Vault conflict", meaning conflict with this account's own prior registration) versus 404
 * ("Resource not found", meaning the ID belongs to a different account entirely) distinction.
 * No password, master password, or unwrapped vault key is ever sent — `wrapped_vault_key_b64`
 * is the already-wrapped key blob the vault's own metadata stores locally.
 */
export async function registerVault(
  client: AuthClient,
  metadata: VaultMetadataRecord,
): Promise<VaultRegistrationResult> {
  try {
    const { status } = await client.authorizedJsonWithStatus<VaultResponse>(
      '/api/v1/vaults',
      { method: 'POST', body: JSON.stringify(toCreateRequest(metadata)) },
      [409],
    )
    if (status === 201) return { status: 'registered' }
    if (status === 409) return { status: 'already-registered' }
    return { status: 'failed', message: 'The server returned an unexpected response.' }
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      if (error.status === 404) return { status: 'owned-elsewhere' }
      return { status: 'failed', message: error.message }
    }
    throw error
  }
}

/**
 * Checks whether `vaultId` is already registered with the server, without writing anything.
 * Used to avoid re-prompting "Register" for a vault a prior session already registered.
 * Returns `null` when the check itself could not be completed (offline, session expired,
 * server error) — this is deliberately distinct from a confirmed "not registered" (404), so
 * the caller never claims a vault is unregistered when it simply could not ask.
 */
export async function checkVaultRegistered(client: AuthClient, vaultId: string): Promise<boolean | null> {
  try {
    const { status } = await client.authorizedJsonWithStatus<VaultResponse>(
      `/api/v1/vaults/${encodeURIComponent(vaultId)}`,
      { method: 'GET' },
      [404],
    )
    if (status === 200) return true
    if (status === 404) return false
    return null
  } catch {
    return null
  }
}

/**
 * Lists every vault the signed-in account owns, account-scoped by the server (never a
 * client-supplied filter — `GET /api/v1/vaults` resolves ownership from the bearer token
 * alone). Returns `null`, not an empty array, when the check itself could not be completed
 * (offline, session expired, server error) — deliberately distinct from a confirmed empty
 * account, so a caller never tells a user "no existing vault" when it simply could not ask.
 */
export async function listVaults(client: AuthClient): Promise<VaultDiscoveryEntry[] | null> {
  try {
    const { status, data } = await client.authorizedJsonWithStatus<VaultDiscoveryWireEntry[]>(
      '/api/v1/vaults',
      { method: 'GET' },
    )
    if (status !== 200 || !Array.isArray(data)) return null
    const entries: VaultDiscoveryEntry[] = []
    for (const value of data as unknown[]) {
      if (typeof value !== 'object' || value === null) return null
      const entry = value as Partial<VaultDiscoveryWireEntry>
      if (
        typeof entry.id !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entry.id)
        || entry.format_version !== 1
        || (entry.kdf_tier !== 'desktop_moderate' && entry.kdf_tier !== 'mobile_constrained')
        || !Number.isSafeInteger(entry.created_at_ms)
        || (entry.created_at_ms as number) < 0
      ) return null
      entries.push({ vaultId: entry.id, kdfTier: entry.kdf_tier, createdAt: entry.created_at_ms as number })
    }
    return entries
  } catch {
    return null
  }
}

/**
 * Fetches the full metadata needed to unlock `vaultId` — including the wrapped vault key —
 * for a device that does not yet have it locally. Returns `null` for "not found or not
 * yours" (404) and for any other failure alike, matching the server's own fail-closed
 * convention of not distinguishing the two. The caller must only ever write this into local
 * storage for a vault the user explicitly chose to join, never automatically.
 */
export type VaultMetadataFetchResult =
  | { status: 'found'; metadata: VaultMetadataRecord }
  | { status: 'not-found' }
  | { status: 'unavailable' }
  | { status: 'invalid-metadata' }

/**
 * Fetches metadata for one explicitly selected vault and distinguishes a confirmed 404 from a
 * transient network/server failure. Server-supplied key metadata stays untrusted until every
 * field, identifier, format and byte length has been validated.
 */
export async function fetchVaultMetadataResult(
  client: AuthClient,
  vaultId: string,
): Promise<VaultMetadataFetchResult> {
  try {
    const { status, data } = await client.authorizedJsonWithStatus<VaultResponse>(
      `/api/v1/vaults/${encodeURIComponent(vaultId)}`,
      { method: 'GET' },
      [404],
    )
    if (status === 404) return { status: 'not-found' }
    if (status !== 200 || data === null) return { status: 'unavailable' }
    if (data.id !== vaultId || data.format_version !== 1) return { status: 'invalid-metadata' }
    if (data.kdf_tier !== 'desktop_moderate' && data.kdf_tier !== 'mobile_constrained') return { status: 'invalid-metadata' }
    if (!Number.isSafeInteger(data.created_at_ms) || data.created_at_ms < 0) return { status: 'invalid-metadata' }
    const kdfSalt = decodeBase64(data.kdf_salt_b64)
    const wrappedVaultKey = decodeBase64(data.wrapped_vault_key_b64)
    if (kdfSalt.length !== 16 || wrappedVaultKey.length !== 73) return { status: 'invalid-metadata' }
    return {
      status: 'found',
      metadata: {
        vaultId: data.id,
        formatVersion: data.format_version,
        kdfSalt,
        kdfTier: data.kdf_tier,
        wrappedVaultKey,
        createdAt: data.created_at_ms,
      },
    }
  } catch {
    return { status: 'unavailable' }
  }
}

/** Compatibility helper for callers that need only the metadata-or-null result. */
export async function fetchVaultMetadata(client: AuthClient, vaultId: string): Promise<VaultMetadataRecord | null> {
  const result = await fetchVaultMetadataResult(client, vaultId)
  return result.status === 'found' ? result.metadata : null
}
