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
  environment_label?: string
  production_blocked: boolean
  production_block_reason?: string
  ready_for_test?: boolean
  config: (SantanderConfigData & { client_id_managed_by_worker?: boolean }) | null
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

export type SantanderEnvironment = 'sandbox' | 'production'

export interface SantanderBill {
  environment: SantanderEnvironment
  beneficiary_code: string
  bank_number: string
  client_number: string | null
  bill_id: string | null
  payer_name: string | null
  payer_document: string | null
  payer_document_kind: 'CPF' | 'CNPJ' | null
  your_number: string | null
  issue_date: string | null
  due_date: string | null
  nominal_value: string | null
  status: string | null
  status_complement: string | null
  paid_value: string | null
  paid_date: string | null
  return_code: string | null
  return_message: string | null
}

export interface BillConsultResponse {
  success: boolean
  query?: {
    beneficiary_code: string
    bank_number: string
    environment: string
  }
  bill?: SantanderBill
  overdue?: boolean
  duration_ms?: number
  error_code?: string
  message?: string
  technical_details?: string
  gateway?: {
    error_stage?: string
    http_status?: number | null
    oauth_error?: string | null
    oauth_error_description?: string | null
    upstream_message?: string | null
    trace_id?: string | null
    elapsed_ms?: number | null
  }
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

export async function getSantanderStatus(
  environment: SantanderEnvironment = 'sandbox',
): Promise<SantanderStatusResponse> {
  return authFetch<SantanderStatusResponse>(
    `/backend/v1/santander/status?environment=${environment}`,
    { method: 'GET' },
  )
}

export async function saveSantanderConfig(data: {
  client_id: string
  beneficiary_code: string
  name?: string
  gateway_url?: string
  environment?: SantanderEnvironment
}): Promise<{ success: boolean; message: string; config?: SantanderConfigData }> {
  return authFetch('/backend/v1/santander/save-config', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

export async function testSantanderConnection(
  environment: SantanderEnvironment = 'sandbox',
): Promise<TestConnectionResponse> {
  return authFetch<TestConnectionResponse>('/backend/v1/santander/test-connection', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

export interface GatewayTestResponse {
  success: boolean
  ok: boolean
  environment?: SantanderEnvironment
  gateway_http_status: number | null
  http_status: number | null
  expires_at: string | null
  expires_in_seconds: number | null
  has_valid_token: boolean
  tested_at: string
  duration_ms: number
  message: string
}

/** Teste completo via gateway: a chamada ao Worker é feita pelo backend, nunca pelo navegador.
 *  ETAPA 04 (v0.0.10): `environment` escolhe a rota do Worker (/auth/token ou /production/auth/token). */
export async function testSantanderGateway(
  environment: SantanderEnvironment = 'sandbox',
): Promise<GatewayTestResponse> {
  return authFetch<GatewayTestResponse>('/backend/v1/santander/gateway-test', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

export async function requestSantanderToken(
  environment: SantanderEnvironment = 'sandbox',
): Promise<TokenResponse> {
  return authFetch<TokenResponse>('/backend/v1/santander/token', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

export async function consultSantanderBill(params: {
  bank_number: string
  beneficiary_code?: string
  environment?: SantanderEnvironment
}): Promise<BillConsultResponse> {
  return authFetch<BillConsultResponse>('/backend/v1/santander/consult-bill', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}
