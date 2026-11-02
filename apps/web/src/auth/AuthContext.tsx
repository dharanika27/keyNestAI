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

  useEffect(() => authClient.onRemoteStatusChange((remotePaused) => {
    setState((current) => ({ ...current, remotePaused }))
  }), [])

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
        if (error instanceof ApiError) setState((current) => ({ ...current, status: 'anonymous', user: null, remotePaused: true, error: error.message }))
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
          setState((current) => ({
            ...current,
            status: 'anonymous',
            user: null,
            remotePaused: true,
            error: error.message,
          }))
        }
        throw error
      }
    },
  }), [state])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
