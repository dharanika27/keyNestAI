# KeyNest AI — Threat Model

This document is updated whenever a new feature or trust boundary is introduced (see `.claude/skills/threat-model-update`).

## 1. Assets

| Asset | Sensitivity |
|---|---|
| Master password | Critical — never stored or transmitted in any form |
| Vault key (DEK) | Critical — must never exist in plaintext outside device memory |
| Wrapped vault key (any wrap: master/recovery/sharing/backup) | High — ciphertext, safe to store server-side, but reveals a vault exists |
| Recovery key / mnemonic | Critical — equivalent to the master password for recovery purposes |
| Vault records (passwords, notes, TOTP seeds, etc.) | Critical — plaintext must never leave the device |
| Account/device/session identifiers | Medium — needed for authorization, not secret but privacy-sensitive |
| Session tokens (access/refresh) | High — bearer credentials for account API access; compromise permits account API actions until revoked or expired, never vault decryption (Phase 6: refresh tokens are now device-bound and independently revocable per device) |
| Metadata (titles, categories, timestamps, ciphertext sizes) | Low/Medium — unavoidably visible to backend and Drive; must be documented, minimized |
| OAuth tokens (Google) | High — scoped credential; compromise allows backup tampering, not vault decryption |
| Sharing key pairs (family vaults) | Critical (private key) / Low (public key) |

## 2. Actors

- **Legitimate user** — one or more authorized devices.
- **Family member** — authorized principal with a distinct identity and key pair.
- **Network attacker** — can observe/intercept traffic between client and backend/Google.
- **Malicious or compromised backend** — full read access to everything `services/api` stores.
- **Malicious or compromised AI provider** — full access to whatever is sent to `services/ai`'s model calls.
- **Attacker with transient device access** — unlocked, in-session device (shoulder surfing, grabbed phone).
- **Attacker with persistent device access** — stolen/compromised device, possibly with disk access while locked.
- **Revoked family member / ex-device** — previously authorized, now removed. Since Phase 6, "ex-device" includes a device revoked independently by the account owner (no family sharing required) — e.g. a lost or stolen device removed from the account's own device list.
- **Malicious Drive content** — a tampered or replayed backup file.

## 3. Threats and mitigations

### 3.1 Backend compromise
- **Threat:** Backend operator or attacker with DB access reads vault contents.
- **Mitigation:** Zero-knowledge design — backend stores ciphertext and wrapped keys only; master key and vault key never transmitted. See `docs/crypto-design.md §5`.
- **Residual risk:** Backend still observes account existence, approximate vault size, access timestamps, IP address, device count. Documented, not eliminated.

### 3.2 Network interception
- **Mitigation:** TLS for all network calls; additionally, payloads are already ciphertext before transmission (defense in depth — TLS compromise alone does not expose vault contents).

### 3.3 Stolen/compromised device (locked)
- **Mitigation:** Vault key wrapped under OS secure storage (Keychain/Keystore) gated by biometric/device credential on mobile; web relies on browser sandboxing and documented reduced guarantees (no OS-level secure enclave in browsers — see `docs/crypto-design.md §7`).
- **Residual risk:** Browser-based key material is only as safe as the browser profile and OS user account; this is disclosed to users, not hidden behind a false security badge.

### 3.4 Stolen/compromised device (unlocked / in-session)
- **Mitigation:** Inactivity auto-lock, explicit lock control, passwords hidden by default, clipboard-clear best effort, no secrets in app-switcher previews where the OS allows suppression.
- **Residual risk:** An attacker with an unlocked device has the same access the user does; this is a session-boundary problem, not solvable by vault cryptography. Documented as a limitation.
- **Residual risk (lock-during-in-flight-operation):** `VaultSession` re-checks lock state (`assertStillUnlocked`) immediately before each secret-touching repository write or before returning decrypted plaintext, so an explicit `lock()` call landing mid-operation stops that operation's effect from completing in the overwhelming majority of cases. For the in-memory reference repository this check-then-act window is effectively closed because the repository's compare-and-swap write (`saveRecordIfVersionMatches`) never yields to the event loop internally. A real transactional backing store (IndexedDB/SQLite, Phase 2/4) must preserve that same atomicity property for this guarantee to hold; this is a requirement on those implementations, not something the vault engine can enforce on their behalf.

### 3.5 Malicious/compromised AI provider
- **Mitigation:** `services/ai` allowlisted tools return only non-secret metadata; policy-check step in the LangGraph workflow rejects any tool result containing fields classified as secret before it reaches the model. See `docs/ai-security-design.md`.
- **Test requirement:** Prompt-injection and exfiltration attempts (Phase 8) must demonstrate no secret ever reaches the model context.

### 3.6 Malicious backup content
- **Threat:** Tampered, truncated, or replayed backup causes data corruption or downgrade to a weaker crypto version.
- **Mitigation:** Backups are authenticated (AEAD), versioned, and restoration re-validates format version and integrity before touching the live vault; a failed/ambiguous restore never silently overwrites existing local data. See `docs/backup-recovery-design.md`.

### 3.7 Revoked family member or device
- **Mitigation:** Revocation rotates the vault key and re-wraps it only for remaining authorized members/devices; revoked principal cannot decrypt future records.
- **Residual risk / explicit non-claim:** A revoked member cannot be made to "forget" secrets already decrypted or copied before revocation. This is documented, not promised otherwise, per CLAUDE.md §8.

### 3.8 Cross-user / cross-vault access via backend API
- **Mitigation:** Every protected backend endpoint enforces authorization scoped to the authenticated account and vault membership; fail closed when authorization cannot be verified. Tested in Phase 3.

### 3.9 Weak master password
- **Mitigation:** Argon2id with tuned parameters raises the cost of offline guessing but cannot fix a guessable password. Client-side strength feedback at vault creation. Documented as a user-dependent residual risk — zero-knowledge design means the server cannot "rescue" a weak-password vault.

### 3.10 Intra-session write conflicts (same vault, concurrent callers)
- **Threat:** Two concurrent calls into the same unlocked `VaultSession` (e.g. `updateRecord` racing a `deleteRecord`, or two concurrent `updateRecord` calls on the same record) could silently resurrect a deleted record or clobber one update with another, since both read a record's state before either has written it back.
- **Mitigation:** `VaultRepository.saveRecordIfVersionMatches` is an atomic compare-and-swap write keyed on the record's version (or on non-existence, for creation). `addRecord`/`updateRecord` use it instead of an unconditional write; a losing writer gets a `RecordConflictError` instead of silently overwriting, per CLAUDE.md §6's "do not assume the last caller to synchronize should always win."
- **Residual risk:** This resolves *detection* of the conflict, not resolution — the losing caller must re-read and decide how to proceed (retry, prompt the user, or abandon the change). No automatic merge is attempted, consistent with the offline-sync design's stance on genuine conflicts (`docs/offline-sync-design.md §4`).

### 3.11 Per-device identity and revocation (Phase 6)

- **Threat:** A device the account owner has revoked (lost, stolen, or simply decommissioned) continues to read or write vault data, or one account's device identity is confused with another's.
- **Mitigation:** Each device is tracked server-side keyed by `(owner_user_id, device_id)` — a composite key, so the same client-chosen `device_id` value under two different accounts is structurally always two independent rows, never a collision or cross-account match. Revoking a device immediately blocks that device's next refresh (401) and re-login (403), and eagerly revokes its currently active refresh token rather than waiting for it to be presented. Refresh-token rotation includes reuse detection (an already-rotated-away token revokes the whole chain) and device-retarget prevention (a refresh request cannot move an already-tracked token to a different `device_id`). Every vault/record/sync endpoint resolves ownership independently of device state, scoped to the authenticated account.
- **Residual risk (stateless access token):** Access tokens are short-lived signed JWTs, not device-bound and not checked against revocation state on each request. A revoked device's already-issued access token keeps working until it naturally expires — capped at 900 seconds, enforced at configuration-load time, not merely a default. Revocation reliably blocks the *next* refresh and re-login; it does not retroactively invalidate a token already issued. Tested and documented (`docs/offline-sync-design.md`, `docs/security-review-phase-6.md`).
- **Residual risk (device_id is not a credential):** `device_id` is client-chosen (a random identifier persisted locally), not proof of possession. Revocation stops a party who does *not* know the account password; it cannot stop someone who does, since they can enroll a new `device_id` and sign in again. This is the same class of limitation as 3.7's "cannot be made to forget" — revocation constrains future access by that device identity, not by that person.
- **Explicit non-claim:** Per CLAUDE.md §8, a revoked device is never claimed to lose data it already synced and decrypted before revocation.

### 3.12 Vault discovery and join from a new device (Phase 6)

- **Threat:** A device joining an account's existing vault for the first time adopts vault metadata (KDF salt, KDF tier, wrapped vault key) it did not generate itself and must obtain from the backend — a compromised or buggy backend returning the wrong, malformed, or tampered metadata could cause the device to join the wrong vault, accept weakened KDF parameters, or silently overwrite different local key material left over from a previously forgotten vault with the same ID.
- **Mitigation:** The client validates every server-supplied field before adopting it — vault ID equality with what was requested, a known format version, a known KDF tier, and correct byte lengths for the decoded salt and wrapped key — and refuses (no write) on any mismatch. Joining a vault ID for which this device already holds *different* local key material (same ID, different salt/tier/wrapped key — e.g. a forgotten-and-rejoined vault) is refused rather than silently overwritten; joining is only ever a no-op or a fresh write, never a replacement. Account-level vault discovery itself is scoped to the authenticated account (never offered or joinable across accounts) and is a listing of the account's own vaults only, never an automatic join.
- **Residual risk:** This does not and cannot authorize decryption — a joined vault still requires the correct master password to unlock (`VaultSession.unlock`), which fails closed on any wrong key. A malicious backend could still withhold or corrupt availability (deny a real vault's metadata, or serve a vault ID the account does not actually own via a bug elsewhere), but it cannot cause a device to decrypt content it should not, consistent with 3.1's zero-knowledge assumption.

### 3.13 Cross-device write conflicts (same vault, different devices)

- **Threat:** Two devices on the same account edit, delete, or edit/delete the same record while offline or concurrently online; naively applying "last writer wins" could silently discard one device's change.
- **Mitigation:** The backend's compare-and-swap write accepts exactly one of two concurrent conflicting operations and rejects the other (409), never applying both. The losing device's rejection is recorded locally as a conflict carrying both the local and remote content and versions — never discarded and never auto-merged. Resolution (keep-local, keep-remote, keep-both) is always an explicit, user-visible action; each one re-validates the conflict and the current local/remote state inside one atomic transaction immediately before writing, so a resolution computed against stale information is refused rather than applied. Keep-both never collides with or silently replaces an existing record — it writes under a newly generated record ID, guarded against reuse of the original ID, an existing record, or another vault. This extends 3.10's same-device conflict detection across the backend-mediated multi-device case.
- **Residual risk:** A record whose unresolved *push* conflict (an ordinary rejected edit) is joined by a second, unrelated, *pull*-sourced conflict on the same record cannot be resolved directly in that window — it is refused, not silently dropped, until the pending operation is adjudicated by the server, at which point it supersedes the stale one. No data loss; a visible, temporary resolution dead end (`docs/publication-state-design.md §18.4`).

## 4. Non-goals / explicit limitations

- Protecting against a fully compromised, actively-in-session device (malware with OS-level access while unlocked).
- Guaranteeing clipboard clearing on every OS/platform.
- Preventing a revoked principal from retaining previously-disclosed plaintext.
- Treating Google account authentication as equivalent to vault decryption authorization.
- Retroactively invalidating an access token already issued to a now-revoked device before it naturally expires (≤900 seconds).
- Treating a client-chosen `device_id` as proof of possession — it identifies an installation, not a person; it is not a credential.

## 5. Open questions

- Exact rate-limiting thresholds for auth endpoints (Phase 3, pending FastAPI auth library selection) — resolved: see `services/api/app/api/auth.py` (register 5/hour/IP, login 10/minute/IP, refresh 20/minute/IP, logout/revoke 30/minute/IP).
- Whether device-loss revocation needs a server-side "kill" signal distinct from key rotation, for faster perceived response even though it cannot erase already-copied data (Phase 6/7) — resolved for the single-owner case: Phase 6 ships exactly this signal (3.11) — per-device revocation blocking future refresh/re-login — independent of any vault-key rotation, which remains Phase 7's mechanism for revoking a *family member's* access to future content. Still open: whether Phase 7 family-vault revocation should also trigger a kill signal against that member's own device identities, or rely on key rotation alone.
- No per-account cap or rate limit on new device enrollment; concurrent first-time login from the same never-before-seen `device_id` can race into an unhandled database error rather than a clean result (Phase 6, deferred — low severity, no data or authorization impact).
- Whether Phase 7 family sharing should extend 3.11's per-device revocation model (now scoped to one account's own devices) to a *family member's* devices, or keep those as separate mechanisms.
