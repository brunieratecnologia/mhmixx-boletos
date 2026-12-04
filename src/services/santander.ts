// src/services/santander.ts (v0.0.12)
// Serviço do painel para a integração Santander (Skip Cloud -> Cloudflare Worker mTLS).
// Cada ambiente (sandbox | production) tem linha própria em santander_configs, com
// dados, status, token e logs independentes. Em Produção, Client ID/Secret ficam só
// no Cloudflare Worker (secrets SANTANDER_PROD_CLIENT_ID / SANTANDER_PROD_CLIENT_SECRET).
// Rotas do Worker: Sandbox POST /auth/token + GET /bills;
// Produção POST /production/auth/token + GET /production/bills.
import pb from '@/lib/pocketbase/client'

export type SantanderEnvironment = 'sandbox' | 'production'

export interface SantanderConfigData {
  id: string
  name: string
  environment: SantanderEnvironment
  environment_label: string
  client_id: string
  client_id_managed_by_worker: boolean
  beneficiary_code: string
  gateway_url: string
  is_active: boolean
  last_connection_status: 'success' | 'error' | 'pending' | 'never_tested' | string
  last_connection_at: string | null
  last_connection_message: string
  token_expires_at: string | null
  has_valid_token: boolean
}

export interface GatewayLastTest {
  status: 'success' | 'error' | string
  http_status: number | null
  tested_at: string
  summary: string
}

export interface SantanderStatusResponse {
  environment: SantanderEnvironment
  environment_label: string
  production_blocked: boolean
  config: SantanderConfigData | null
  ready_for_test: boolean
  backend_secrets: {
    client_secret_present: boolean
    certificate_present: boolean
    private_key_present: boolean
    type: string
    gateway_token_present: boolean
  }
  last_gateway_test?: GatewayLastTest | null
  mtls_spike: {
    supported_by_runtime: boolean
    reason: string
  }
}

export interface TokenResponse {
  success: boolean
  message: string
  expires_at: string | null
  expires_in: number | null
  http_status: number
  duration_ms: number
  endpoint: string
  token_type?: string | null
  sanitized_token?: string | null
  error_code?: string | null
  technical_details?: string | null
  resolution?: string | null
}

export interface TestConnectionResponse {
  success: boolean
  reachable: boolean
  http_status: number
  host: string
  duration_ms: number
  client_secret_configured: boolean
  message: string
  notes?: string | null
}

export interface GatewayTestResponse {
  success: boolean
  ok: boolean
  environment: SantanderEnvironment
  gateway_http_status: number | null
  http_status: number | null
  expires_at: string | null
  expires_in_seconds: number | null
  has_valid_token: boolean
  tested_at: string
  duration_ms: number
  message: string
}

export interface SantanderBill {
  environment: SantanderEnvironment
  beneficiary_code: string | null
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
  message?: string
  error_code?: string | null
  trace_id?: string | null
  query: {
    beneficiary_code: string | null
    bank_number: string
    environment: SantanderEnvironment
  }
  bill: SantanderBill | null
  overdue: boolean
  gateway: {
    http_status: number
    elapsed_ms: number | null
    trace_id?: string | null
  }
  duration_ms: number
}

const AUTH_TOKEN_KEY = 'admin_auth_token'
const ADMIN_MODEL_KEY = 'admin_auth_model'

function request<T>(path: string, options: Record<string, unknown> = {}): Promise<T> {
  const token = localStorage.getItem(AUTH_TOKEN_KEY)
  return pb.send(path, {
    ...options,
    headers: {
      ...(options.headers as Record<string, string> | undefined),
      ...(token ? { Authorization: token } : {}),
    },
  } as Record<string, unknown>) as Promise<T>
}

/** GET /backend/v1/santander/status — status do ambiente informado. */
export function getSantanderStatus(environment: SantanderEnvironment = 'sandbox') {
  return request<SantanderStatusResponse>(
    '/backend/v1/santander/status?environment=' + encodeURIComponent(environment),
  )
}

/** POST /backend/v1/santander/save-config — grava a config DO ambiente informado. */
export function saveSantanderConfig(
  data: Partial<SantanderConfigData> & { environment: SantanderEnvironment },
) {
  return request<{
    success: boolean
    message: string
    config: SantanderConfigData
  }>('/backend/v1/santander/save-config', {
    method: 'POST',
    body: JSON.stringify(data),
  })
}

/** POST /backend/v1/santander/token — solicita token ao Worker na rota do ambiente. */
export function getSantanderToken(environment: SantanderEnvironment = 'sandbox') {
  return request<TokenResponse>('/backend/v1/santander/token', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

/** POST /backend/v1/santander/test-connection — teste de conexão do ambiente. */
export function testSantanderConnection(environment: SantanderEnvironment = 'sandbox') {
  return request<TestConnectionResponse>('/backend/v1/santander/test-connection', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

/** POST /backend/v1/santander/gateway-test — teste explícito via Cloudflare Worker. */
export function testSantanderGateway(environment: SantanderEnvironment = 'sandbox') {
  return request<GatewayTestResponse>('/backend/v1/santander/gateway-test', {
    method: 'POST',
    body: JSON.stringify({ environment }),
  })
}

/** POST /backend/v1/santander/consult-bill — consulta de boleto pelo Nosso Número. */
export function consultSantanderBill(params: {
  environment: SantanderEnvironment
  bank_number: string
  beneficiary_code?: string
}) {
  return request<BillConsultResponse>('/backend/v1/santander/consult-bill', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}
