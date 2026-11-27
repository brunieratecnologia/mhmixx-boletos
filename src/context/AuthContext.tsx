import React, { createContext, useContext, useEffect, useState } from 'react'
import {
  getCurrentUser,
  isAuthenticated,
  loginAdmin,
  logoutAdmin,
  AdminUser,
} from '@/services/auth'

interface AuthContextType {
  user: AdminUser | null
  isLoggedIn: boolean
  isLoading: boolean
  login: (email: string, pass: string) => Promise<{ success: boolean; error?: string }>
  logout: () => void
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  isLoggedIn: false,
  isLoading: true,
  login: async () => ({ success: false }),
  logout: () => {},
})

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AdminUser | null>(null)
  const [isLoggedIn, setIsLoggedIn] = useState(false)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    const valid = isAuthenticated()
    setIsLoggedIn(valid)
    if (valid) {
      setUser(getCurrentUser())
    } else {
      setUser(null)
    }
    setIsLoading(false)
  }, [])

  const login = async (email: string, pass: string) => {
    const { user: loggedUser, error } = await loginAdmin(email, pass)
    if (error || !loggedUser) {
      return { success: false, error: error || 'Erro de autenticação' }
    }
    setUser(loggedUser)
    setIsLoggedIn(true)
    return { success: true }
  }

  const logout = () => {
    logoutAdmin()
    setUser(null)
    setIsLoggedIn(false)
  }

  return (
    <AuthContext.Provider value={{ user, isLoggedIn, isLoading, login, logout }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}
