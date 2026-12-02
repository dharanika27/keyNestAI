import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { authClient, ApiError } from '../api/authClient'
import { AuthContext, type AuthContextValue, type AuthState } from './authTypes'

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    status: 'anonymous',
    user: null,
    remotePaused: false,
    error: null,
  })

  useEffect(() => {
    const removeRemoteListener = authClient.onRemoteStatusChange((remotePaused) => {
      setState((current) => ({ ...current, remotePaused }))
    })
    const removeInvalidatedListener = authClient.onSessionInvalidated(() => {
      setState((current) => ({
        ...current,
        status: 'anonymous',
        user: null,
        remotePaused: true,
        error: 'Your account session has expired or this device was revoked. Sign in again to sync. Your encrypted local vault data remains on this device.',
      }))
    })
    return () => {
      removeRemoteListener()
      removeInvalidatedListener()
    }
  }, [])

  const value = useMemo<AuthContextValue>(() => ({
    ...state,
    clearError() {
      setState((current) => ({ ...current, error: null }))
    },
    async register(email, password) {
      setState((current) => ({ ...current, error: null }))
      try {
        return await authClient.register({ email, password })
      } catch (error) {
        if (error instanceof ApiError) setState((current) => ({ ...current, error: error.message }))
        throw error
      }
    },
    async login(email, password) {
      setState((current) => ({ ...current, status: 'refreshing', error: null }))
      try {
        await authClient.login({ email, password })
        const user = await authClient.currentUser()
        setState((current) => ({ ...current, status: 'authenticated', user, remotePaused: false }))
        return user
      } catch (error) {
        if (error instanceof ApiError) {
          authClient.clearSession()
          const message = error.status === 403
            ? 'This device has been revoked and cannot sign in again. Your encrypted local vault data remains on this device.'
            : error.status === 401
              ? 'The email or account password was not accepted.'
              : error.message
          setState((current) => ({ ...current, status: 'anonymous', user: null, remotePaused: true, error: message }))
        }
        throw error
      }
    },
    async logout() {
      try {
        await authClient.logout()
      } finally {
        setState((current) => ({ ...current, status: 'anonymous', user: null, remotePaused: true }))
      }
    },
    async refresh() {
      setState((current) => ({ ...current, status: 'refreshing', error: null }))
      try {
        const tokens = await authClient.refresh()
        const user = await authClient.currentUser()
        setState((current) => ({ ...current, status: 'authenticated', user, remotePaused: false }))
        return tokens
      } catch (error) {
        if (error instanceof ApiError) {
          const sessionStillAvailable = authClient.getAccessToken() !== null && error.status !== 401 && error.status !== 403
          setState((current) => ({
            ...current,
            status: sessionStillAvailable ? 'authenticated' : 'anonymous',
            user: sessionStillAvailable ? current.user : null,
            remotePaused: true,
            error: error.status === 401 || error.status === 403
              ? 'Your account session has expired or this device was revoked. Sign in again to sync. Your encrypted local vault data remains on this device.'
              : error.message,
          }))
        }
        throw error
      }
    },
  }), [state])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
