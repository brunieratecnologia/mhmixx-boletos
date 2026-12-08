// src/services/santander.ts (v0.0.21)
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
    /** v0.0.30 — todas as mensagens de validação do Santander (sanitizadas). */
    validation_messages?: string[]
    /** v0.0.30 — estrutura completa de validação, sanitizada pelo Worker. */
    validation_details?: unknown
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
    /** v0.0.30 — todas as mensagens de validação do Santander (sanitizadas). */
    validation_messages?: string[]
    /** v0.0.30 — estrutura completa de validação, sanitizada pelo Worker. */
    validation_details?: unknown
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
  /** v0.0.14: identidade do boleto validada no backend (bankNumber consultado = retornado). */
  identity_ok?: boolean
  /** Aviso quando o bankNumber retornado difere do consultado (null/ausente = OK). */
  identity_note?: string | null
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

/** Diagnóstico sanitizado do download do PDF (v0.0.20) — nunca traz URL, SAS
 * nem token: apenas números, domínio e presença de parâmetros de autorização. */
export interface BillPdfDownloadDiag {
  /** v0.0.21 — hostname exato bloqueado pela allowlist (sem URL nem valores SAS). */
  blocked_host: string | null
  /** v0.0.21 — 'initial' (endereço inicial) | 'redirect' | null. */
  blocked_stage: 'initial' | 'redirect' | null
  /** v0.0.21 — quantos redirecionamentos válidos precederam o bloqueio. */
  redirect_count: number | null
  link_http_status: number | null
  link_content_type: string | null
  link_has_query: boolean
  link_query_param_names: string[]
  link_has_authorization_params: boolean
  download_http_status: number | null
  download_content_type: string | null
  download_bytes: number | null
  download_final_host: string | null
  download_followed_redirect: boolean
  storage_error_code: string | null
  elapsed_ms: number | null
  /** v0.0.23 — assinatura %PDF- conferida pelo Worker (true/false). */
  pdf_signature_ok?: boolean | null
  /** v0.0.23 — Content-Type de origem aceito (application/pdf ou application/octet-stream). */
  content_type_ok?: boolean | null
  /** v0.0.23 — Content-Type exatamente como veio do Santander (sanitizado). */
  original_content_type?: string | null
  /** v0.0.23 — tipo após normalização do Worker (sempre application/pdf no sucesso). */
  normalized_content_type?: string | null
}

/** Resposta do hook do PDF (ETAPA 06 — POST /backend/v1/santander/bill-pdf). */
export interface BillPdfResponse {
  success: boolean
  /** Mensagem sanitizada do hook (erro) — nunca traz token/credencial. */
  message?: string
  error_code?: string | null
  environment?: SantanderEnvironment
  query?: {
    bank_number_sent: string
    beneficiary_code: string
    /** BillIdPDF = BankNumber.BeneficiaryCode (ordem invertida vs. consulta detalhada). */
    bill_id_pdf: string
    payer_document_original: string | null
    payer_document_normalized: string | null
    payer_document_kind: 'CPF' | 'CNPJ' | null
  }
  /** v0.0.20 — PDF real baixado pelo Worker e repassado em base64 (sem link). */
  pdf?: {
    content_base64: string
    size_bytes: number
    content_type: string | null
    signature_ok: boolean
    generated_at: string | null
    link_host: string | null
    download: BillPdfDownloadDiag | null
  }
  /** Compatibilidade com a resposta anterior (link direto) — nunca renderizado. */
  pdf_link?: string | null
  /** v0.0.21 — diagnóstico sanitizado do download também em falha (502 do hook). */
  download?: BillPdfDownloadDiag | null
  gateway?: {
    http_status: number | null
    elapsed_ms: number | null
    error_stage?: string
    upstream_message?: string | null
    trace_id?: string | null
  }
  technical_details?: string | null
  duration_ms?: number
}

/** Resultado combinado simples+detalhado (v0.0.14 — tela única de consulta). */
export interface BillCompleteResult {
  simple: BillConsultResponse | null
  detail: BillDetailResponse | null
  combined: {
    payer_name: string | null
    payer_document: string | null
    payer_document_type: string | null
    nominal_value: string | null
    due_date: string | null
    status: string | null
    paid_value: string | null
    portfolio: string | null
    digitable_line: string | null
    bar_code: string | null
  }
  /** null = tudo bem; string = motivo pelo qual os complementares falharam. */
  detail_warning: string | null
  detail_error_code: string | null
}

/**
 * v0.0.14 — fluxo da tela única: consulta simples homologada → Bill ID
 * (beneficiaryCode.bankNumber) → consulta detalhada tipoConsulta=bankslip →
 * combinação dos dados. Se a detalhada falhar, preserva os dados da simples e
 * sinaliza que os complementares não foram recuperados.
 */
export async function consultBillComplete(params: {
  environment: SantanderEnvironment
  bank_number: string
  beneficiary_code?: string
}): Promise<BillCompleteResult> {
  // 1) Consulta simples (já homologada em Produção).
  let simple: BillConsultResponse | null = null
  try {
    simple = await consultSantanderBill(params)
  } catch {
    simple = null
  }

  // 2) beneficiaryCode e bankNumber retornados; Bill ID = beneficiaryCode.bankNumber.
  const returnedBeneficiary = simple?.bill?.beneficiary_code || params.beneficiary_code || ''
  const returnedBankNumber = simple?.bill?.bank_number || params.bank_number || ''
  const billId =
    returnedBeneficiary && returnedBankNumber
      ? `${returnedBeneficiary}.${returnedBankNumber}`
      : null

  // 3) Consulta detalhada — mesmo sem a simples OK, tenta com o que o usuário digitou.
  let detail: BillDetailResponse | null = null
  try {
    detail = await consultSantanderBillDetail({
      environment: params.environment,
      bank_number: returnedBankNumber || params.bank_number,
      beneficiary_code: returnedBeneficiary || params.beneficiary_code,
      tipo_consulta: 'bankslip',
    })
  } catch {
    detail = null
  }

  const detailOk = Boolean(detail?.success && detail.bill)
  const detailWarning = detailOk
    ? null
    : detail?.message ||
      'Não foi possível recuperar os dados complementares (pagador, linha digitável, código de barras).'

  const combined = {
    payer_name: detail?.bill?.payer?.name || null,
    payer_document: detail?.bill?.payer?.document_number || null,
    payer_document_type: detail?.bill?.payer?.document_type || null,
    nominal_value: detail?.bill?.nominal_value || simple?.bill?.nominal_value || null,
    due_date: detail?.bill?.due_date || simple?.bill?.due_date || null,
    status: detail?.bill?.status || simple?.bill?.status || null,
    paid_value: detail?.bill?.paid_value || simple?.bill?.paid_value || null,
    portfolio:
      detail?.bill?.bankslip?.portfolio != null ? String(detail.bill.bankslip.portfolio) : null,
    digitable_line: detail?.bill?.bankslip?.digitable_line || null,
    bar_code: detail?.bill?.bankslip?.bar_code || null,
  }

  return {
    simple,
    detail,
    combined,
    detail_warning: detailWarning,
    detail_error_code: detail?.error_code || null,
  }
}

/**
 * ETAPA 06 (v0.0.20) — POST /backend/v1/santander/bill-pdf.
 * Solicita a segunda via OFICIAL em PDF do Santander (POST /bills/{bill_id}/
 * bank_slips) usando os dados JÁ recuperados na consulta completa — sem
 * redigitar CNPJ ou Nosso Número. O Worker solicita o link, valida a allowlist
 * de hosts oficiais e BAIXA o PDF imediatamente (o link oficial tem validade
 * de 5 minutos e não é exposto ao navegador); o hook Skip valida
 * tamanho/Content-Type/assinatura %PDF- e repassa o binário em base64.
 */
export function requestBillPdf(payload: {
  environment: SantanderEnvironment
  bank_number: string
  beneficiary_code?: string
  payer_document_number?: string
}) {
  return request<BillPdfResponse>('/backend/v1/santander/bill-pdf', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}
