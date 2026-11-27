// src/services/auth.ts
import pb from '@/lib/pocketbase/client'

export interface AdminUser {
  id: string
  email: string
  name: string
  avatar?: string
}

export function getCurrentUser(): AdminUser | null {
  if (pb.authStore.isValid && pb.authStore.record) {
    const rec = pb.authStore.record
    return {
      id: rec.id,
      email: rec.email || '',
      name: rec.name || 'Administrador',
      avatar: rec.avatar || undefined,
    }
  }
  return null
}

export function isAuthenticated(): boolean {
  return pb.authStore.isValid
}

export async function loginAdmin(
  email: string,
  password: string,
): Promise<{ user: AdminUser | null; error: string | null }> {
  try {
    const authData = await pb.collection('users').authWithPassword(email.trim(), password)
    return {
      user: {
        id: authData.record.id,
        email: authData.record.email || '',
        name: authData.record.name || 'Administrador',
      },
      error: null,
    }
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : 'Falha na autenticação. Verifique e-mail e senha.'
    return { user: null, error: message }
  }
}

export function logoutAdmin(): void {
  pb.authStore.clear()
}
