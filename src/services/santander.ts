// src/services/santander.ts (v0.0.13)
// Serviço do painel para a integração Santander (Skip Cloud -> Cloudflare Worker mTLS).
// Cada ambiente (sandbox | production) tem linha própria em santander_configs, com
// dados, status, token e logs independentes. Em Produção, Client ID/Secret ficam só
// no Cloudflare Worker (secrets SANTANDER_PROD_CLIENT_ID / SANTANDER_PROD_CLIENT_SECRET).
// Rotas do Worker: Sandbox POST /auth/token + GET /bills + GET /bill-detail;
// Produção POST /production/auth/token + GET /production/bills + GET /production/bill-detail.
// v0.0.13 (OpenAPI 3.0.3 oficial): Nosso Número string 1–13 dígitos (DV com
// separador aceito), _content aceito como objeto/array/vazio/incompleto e
// consulta detalhada GET /bills/{bill_id}?tipoConsulta=bankslip.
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
  /** CORREÇÃO 02: documentNumber no BankSlipSimpleResponse é o documento do BENEFICIÁRIO. */
  document_number_beneficiary: string | null
  participant_code: string | null
  issue_date: string | null
  due_date: string | null
  nominal_value: string | null
  status: string | null
  status_complement: string | null
  interest_value: string | null
  discount_value: string | null
  deduction_value: string | null
  paid_value: string | null
  return_code: string | null
  return_ok?: boolean
  records_returned?: number
}

/** Diagnóstico administrativo (CORREÇÃO 04): JSON original sanitizado, sem dados brutos. */
export interface ConsultDiagnosis {
  http_status: number | null
  return_code: string | null
  message: string | null
  content_records: number | null
  sanitized_json: string | null
  duration_ms: number | null
}

export interface BillQuery {
  beneficiary_code: string | null
  bank_number_sent: string
  bank_number_input: string
  environment: SantanderEnvironment
}

export interface BillConsultResponse {
  success: boolean
  message?: string
  error_code?: string | null
  trace_id?: string | null
  query: BillQuery
  bill: SantanderBill | null
  overdue: boolean | null
  diagnosis?: ConsultDiagnosis | null
  gateway: {
    http_status: number
    elapsed_ms: number | null
    trace_id?: string | null
  }
  duration_ms: number
}

/** Pagador (CORREÇÃO 03 — payerData do exemplo oficial do OpenAPI). */
export interface BillPayerData {
  name: string | null
  document_number: string | null
  document_type: 'CPF' | 'CNPJ' | string | null
  address: string | null
  neighborhood: string | null
  city: string | null
  state: string | null
  zip_code: string | null
  email: string | null
}

/** Dados do boleto (CORREÇÃO 03 — bankslipData do exemplo oficial do OpenAPI). */
export interface BillBankslipData {
  digitable_line: string | null
  bar_code: string | null
  portfolio: number | null
  modality: number | null
  currency: string | null
  processing_date: string | null
  entry_date: string | null
  document_kind: string | null
}

export interface BillDetailResponse {
  success: boolean
  message?: string
  error_code?: string | null
  bill_id?: string
  tipo_consulta?: string
  query?: BillQuery & { bill_id?: string; tipo_consulta?: string }
  bill: BillDetailBill | null
  /** CORREÇÃO 04 — diagnóstico administrativo do JSON original sanitizado. */
  http_status?: number | null
  return_code?: string | null
  sanitized_message?: string | null
  sanitized_json?: string | null
  duration_ms?: number | null
  gateway?: {
    http_status: number
    elapsed_ms: number | null
    trace_id?: string | null
  }
}

/** Boleto da consulta DETALHADA (bill-detail, tipoConsulta=bankslip). */
export interface BillDetailBill {
  environment: SantanderEnvironment
  bill_id: string | null
  tipo_consulta?: string | null
  beneficiary_code: string | null
  bank_number: string
  client_number: string | null
  due_date: string | null
  issue_date: string | null
  nominal_value: string | null
  status: string | null
  status_complement: string | null
  paid_value: string | null
  return_code: string | null
  return_ok: boolean
  payer: BillPayerData
  bankslip: BillBankslipData
  records_returned: number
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

/** POST /backend/v1/santander/consult-bill — consulta básica pelo Nosso Número. */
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

/** POST /backend/v1/santander/bill-detail — consulta DETALHADA (GET /bills/{bill_id}?tipoConsulta=bankslip). */
export function consultSantanderBillDetail(params: {
  environment: SantanderEnvironment
  bank_number: string
  beneficiary_code?: string
  tipo_consulta?: string
}) {
  return request<BillDetailResponse>('/backend/v1/santander/bill-detail', {
    method: 'POST',
    body: JSON.stringify(params),
  })
}
