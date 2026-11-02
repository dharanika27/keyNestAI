import { createContext, useContext } from 'react'
import type { TokenResponse, UserResponse } from '../api/authClient'

export interface AuthState {
  status: 'anonymous' | 'authenticated' | 'refreshing'
  user: UserResponse | null
  remotePaused: boolean
  error: string | null
}

export interface AuthContextValue extends AuthState {
  register: (email: string, password: string) => Promise<UserResponse>
  login: (email: string, password: string) => Promise<UserResponse>
  logout: () => Promise<void>
  refresh: () => Promise<TokenResponse>
  clearError: () => void
}

export const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext)
  if (!context) throw new Error('useAuth must be used within an AuthProvider.')
  return context
}
