import { encodeBase64, type VaultMetadataRecord } from '@keynest/shared'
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
