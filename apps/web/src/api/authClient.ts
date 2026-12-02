import { getOrCreateDeviceId } from '../lib/deviceId'

export interface RegisterRequest {
  email: string
  password: string
}

export interface LoginRequest {
  email: string
  password: string
}

interface LoginWireRequest extends LoginRequest {
  device_id: string
}

interface DeviceScopedWireRequest {
  device_id: string
}

export interface UserResponse {
  id: string
  email: string
}

export interface TokenResponse {
  access_token: string
  token_type: string
  expires_in: number
}

export class ApiError extends Error {
  readonly status: number
  readonly kind: 'network' | 'authentication' | 'http'
  /** Parsed JSON body of the failed response, when one was returned. Never logged. */
  readonly body: unknown

  constructor(
    message: string,
    status: number,
    kind: 'network' | 'authentication' | 'http' = 'http',
    body: unknown = null,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.kind = kind
    this.body = body
  }
}

interface AuthClientOptions {
  fetchImpl?: typeof fetch
  /**
   * Overrides the per-installation device ID this client sends on login/refresh, instead of
   * `getOrCreateDeviceId()`'s own `window.localStorage`-backed lookup. Production code never
   * sets this — the browser-persisted ID is exactly what's wanted there. It exists so a test
   * simulating several independent devices in one process (which has no real, separate
   * browser storage per "device") can give each one its own stable identity; without it,
   * `getOrCreateDeviceId()`'s fallback (triggered by `window` not existing outside a browser)
   * would mint a fresh random ID on every single call, breaking the "stable per installation"
   * invariant Milestone 6.1's device tracking depends on.
   */
  deviceId?: string
}

export class AuthClient {
  private accessToken: string | null = null
  private refreshPromise: Promise<TokenResponse> | null = null
  private readonly fetchImpl: typeof fetch
  private readonly deviceIdOverride: string | undefined
  private readonly remoteListeners = new Set<(paused: boolean) => void>()
  private readonly invalidatedListeners = new Set<() => void>()

  constructor(options: AuthClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.deviceIdOverride = options.deviceId
  }

  private resolveDeviceId(): string {
    return this.deviceIdOverride ?? getOrCreateDeviceId()
  }

  onRemoteStatusChange(listener: (paused: boolean) => void): () => void {
    this.remoteListeners.add(listener)
    return () => this.remoteListeners.delete(listener)
  }

  onSessionInvalidated(listener: () => void): () => void {
    this.invalidatedListeners.add(listener)
    return () => this.invalidatedListeners.delete(listener)
  }

  private notifySessionInvalidated() {
    for (const listener of this.invalidatedListeners) listener()
  }

  private setRemotePaused(paused: boolean) {
    for (const listener of this.remoteListeners) listener(paused)
  }

  setAccessToken(token: string | null) {
    this.accessToken = token
    if (token !== null) this.setRemotePaused(false)
  }

  clearSession() {
    this.accessToken = null
    this.setRemotePaused(true)
  }

  getAccessToken(): string | null {
    return this.accessToken
  }

  /**
   * `acceptStatuses` lists non-2xx statuses whose JSON body is a valid result for the
   * caller (sync push returns per-operation results with 409). Other failures throw.
   */
  private async requestRaw<T>(
    path: string,
    init: RequestInit = {},
    acceptStatuses: readonly number[] = [],
  ): Promise<{ response: Response; data: T | null }> {
    // `Headers` instances have no own enumerable properties, so spreading them silently
    // drops every header, including Authorization. Normalize through the Headers API.
    const headers = new Headers(init.headers)
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
    let response: Response
    try {
      response = await this.fetchImpl(path, {
        ...init,
        credentials: 'include',
        headers,
      })
    } catch {
      this.setRemotePaused(true)
      throw new ApiError('Unable to reach KeyNest AI.', 0, 'network')
    }

    if (response.status === 204) return { response, data: null }

    const text = await response.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }

    if (!response.ok && !acceptStatuses.includes(response.status)) {
      const detail = typeof data === 'object' && data !== null && 'detail' in data
        ? String((data as { detail: unknown }).detail)
        : 'The request could not be completed.'
      throw new ApiError(detail, response.status, response.status === 401 ? 'authentication' : 'http', data)
    }

    return { response, data: data as T }
  }

  private async authorizedRaw<T>(
    path: string,
    init: RequestInit = {},
    retried = false,
    acceptStatuses: readonly number[] = [],
  ): Promise<{ response: Response; data: T | null }> {
    const headers = new Headers(init.headers)
    if (this.accessToken) headers.set('authorization', `Bearer ${this.accessToken}`)

    try {
      return await this.requestRaw<T>(path, { ...init, headers }, acceptStatuses)
    } catch (error: unknown) {
      if (!(error instanceof ApiError) || error.status !== 401 || retried) throw error
      await this.refresh()
      return this.authorizedRaw<T>(path, init, true, acceptStatuses)
    }
  }

  private async authorizedRequest<T>(path: string, init: RequestInit = {}): Promise<T | null> {
    const { data } = await this.authorizedRaw<T>(path, init)
    return data
  }

  /**
   * Authenticated JSON request that also reports the HTTP status. A 401 refreshes the
   * session once and retries. A status in `acceptStatuses` returns its body instead of
   * throwing, so sync push can read per-operation results from a 409.
   */
  authorizedJsonWithStatus<T>(
    path: string,
    init: RequestInit = {},
    acceptStatuses: readonly number[] = [],
  ): Promise<{ status: number; data: T | null }> {
    return this.authorizedRaw<T>(path, init, false, acceptStatuses).then(({ response, data }) => ({
      status: response.status,
      data,
    }))
  }

  async register(payload: RegisterRequest): Promise<UserResponse> {
    const { data } = await this.requestRaw<UserResponse>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
    if (!data) throw new ApiError('Registration returned an empty response.', 0)
    return data
  }

  async login(payload: LoginRequest): Promise<TokenResponse> {
    const wirePayload: LoginWireRequest = { ...payload, device_id: this.resolveDeviceId() }
    const { data } = await this.requestRaw<TokenResponse>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify(wirePayload),
    })
    if (!data) throw new ApiError('Login returned an empty response.', 0)
    this.setAccessToken(data.access_token)
    return data
  }

  async currentUser(): Promise<UserResponse> {
    const data = await this.authorizedRequest<UserResponse>('/api/v1/auth/me', { method: 'GET' })
    if (!data) throw new ApiError('Current-user lookup returned an empty response.', 0)
    return data
  }

  refresh(): Promise<TokenResponse> {
    if (this.refreshPromise) return this.refreshPromise

    const wirePayload: DeviceScopedWireRequest = { device_id: this.resolveDeviceId() }
    this.refreshPromise = this.requestRaw<TokenResponse>('/api/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify(wirePayload),
    }).then(({ data }) => {
      if (!data) throw new ApiError('Refresh returned an empty response.', 0)
      this.setAccessToken(data.access_token)
      return data
    }).catch((error: unknown) => {
      // Only a rejected refresh credential ends the session. Network failures, 429, and
      // 5xx are transient: the session is kept, so the caller can retry later.
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        this.clearSession()
        this.notifySessionInvalidated()
      }
      throw error instanceof ApiError
        ? error
        : new ApiError('Unable to refresh the session.', 0, 'authentication')
    }).finally(() => {
      this.refreshPromise = null
    })

    return this.refreshPromise
  }

  async logout(): Promise<void> {
    if (!this.accessToken) {
      try {
        await this.refresh()
      } catch {
        this.clearSession()
        return
      }
    }

    // Scoped to this device: signing out here must not end every other device's session
    // (services/api's logout revokes everything only when no device_id is sent).
    const wirePayload: DeviceScopedWireRequest = { device_id: this.resolveDeviceId() }
    try {
      await this.authorizedRequest('/api/v1/auth/logout', {
        method: 'POST',
        body: JSON.stringify(wirePayload),
      })
    } finally {
      this.clearSession()
    }
  }
}

export const authClient = new AuthClient()
