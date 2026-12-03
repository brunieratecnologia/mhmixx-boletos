// src/services/santander.ts
import pb from '@/lib/pocketbase/client'

export interface SantanderConfigData {
  id?: string
  name: string
  client_id: string
  beneficiary_code: string
  is_active?: boolean
  last_connection_status?: 'success' | 'error' | 'pending' | 'never_tested'
  last_connection_at?: string | null
  last_connection_message?: string
  token_expires_at?: string | null
  has_valid_token?: boolean
  gateway_url?: string
}

export interface GatewayLastTest {
  status: string
  http_status: number | null
  tested_at: string
  summary: string
}

export interface SantanderStatusResponse {
  environment: 'sandbox' | 'production'
  production_blocked: boolean
  production_block_reason: string
  config: SantanderConfigData | null
  backend_secrets: {
    client_secret_present: boolean
    certificate_present: boolean
    private_key_present: boolean
    type: string
    gateway_token_present?: boolean
  }
  gateway_last_test?: GatewayLastTest | null
  mtls_spike: {
    supported_by_runtime: boolean
    reason: string
  }
}

export interface TokenResponse {
  success: boolean
  message: string
  expires_in?: number
  expires_at?: string
  token_type?: string
  sanitized_token?: string
  duration_ms?: number
  error_code?: string
  technical_details?: string
  resolution?: string
  endpoint?: string
}

export interface TestConnectionResponse {
  success: boolean
  reachable: boolean
  http_status: number
  host: string
  duration_ms: number
  client_secret_configured: boolean
  message: string
  notes?: string
}

export interface BillConsultResponse {
  success: boolean
  http_status: number
  query: {
    beneficiaryCode: string
    bankNumber: string
    environment: string
  }
  result?: unknown
  duration_ms: number
  error_code?: string
  message?: string
  technical_details?: string
  resolution?: string
}

const BACKEND_BASE = (import.meta.env.VITE_POCKETBASE_URL || '').replace(/\/$/, '')

/**
 * Realiza fetch seguro com o cabeçalho Authorization do PocketBase
 */
async function authFetch<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const token = pb.authStore.token
  const headers = new Headers(options.headers || {})
  headers.set('Content-Type', 'application/json')
  if (token) {
    headers.set('Authorization', token)
  }

  const response = await fetch(`${BACKEND_BASE}${endpoint}`, {
    ...options,
    headers,
  })

  const data = await response.json().catch(() => ({
    message: `Erro HTTP ${response.status}`,
    success: false,
  }))

  if (!response.ok && data.success === undefined) {
    data.success = false
  }

  return data as T
}

export async function getSantanderStatus(): Promise<SantanderStatusResponse> {
  return authFetch<SantanderStatusResponse>('/backend/v1/santander/status', {
    method: 'GET',
  })
}

export async function saveSantanderConfig(data: {
  client_id: string
  beneficiary_code: string
  name?: string
  gateway_url?: string
}): Promise<{ success: boolean; message: string; config?: SantanderConfigData }> {
  return authFetch('/backend/v1/santander/save-config', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function testSantanderConnection(): Promise<TestConnectionResponse> {
  return authFetch<TestConnectionResponse>('/backend/v1/santander/test-connection', {
    method: 'POST',
  })
}

export interface GatewayTestResponse {
  success: boolean
  ok: boolean
  gateway_http_status: number | null
  http_status: number | null
  expires_at: string | null
  expires_in_seconds: number | null
  has_valid_token: boolean
  tested_at: string
  duration_ms: number
  message: string
}

/** Teste completo via gateway: a chamada ao Worker é feita pelo backend, nunca pelo navegador. */
export async function testSantanderGateway(): Promise<GatewayTestResponse> {
  return authFetch<GatewayTestResponse>('/backend/v1/santander/gateway-test', {
    method: 'POST',
  })
}

export async function requestSantanderToken(): Promise<TokenResponse> {
  return authFetch<TokenResponse>('/backend/v1/santander/token', {
    method: 'POST',
  })
}

export async function consultSantanderBill(params: {
  bank_number: string
  beneficiary_code?: string
}): Promise<BillConsultResponse> {
  return authFetch<BillConsultResponse>('/backend/v1/santander/consult-bill', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}
