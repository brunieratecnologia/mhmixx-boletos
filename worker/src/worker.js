/**
 * MHMIXX BOLETOS — gateway mTLS para o Santander (Cloudflare Worker).
 *
 * Ambientes: Sandbox (homologado) e Produção (Etapa 04), com caminhos distintos:
 * - Sandbox:    POST /auth/token            GET /bills            GET /bill-detail
 * - Produção:   POST /production/auth/token GET /production/bills GET /production/bill-detail
 *
 * Funções:
 * 1. Obter o access token OAuth 2.0 (client_credentials) do Santander,
 *    passando pelo binding de certificado de cliente (mTLS) env.MTLS_CERT.
 * 2. Consulta individual de boleto pelo Nosso Número (bankNumber), usando o
 *    Access Token mantido internamente pelo Worker.
 *
 * Regras de segurança:
 * - Nenhum fetch global: a saída ao Santander sempre usa env.MTLS_CERT.fetch.
 * - Destinatários fixos no código (sem proxy genérico, sem URL por parâmetro).
 * - Credenciais só em Secrets do Wrangler: Sandbox usa SANTANDER_CLIENT_ID /
 *   SANTANDER_CLIENT_SECRET; Produção usa SANTANDER_PROD_CLIENT_ID /
 *   SANTANDER_PROD_CLIENT_SECRET (não reutiliza os do Sandbox).
 * - O token fica somente em memória, em caches SEPARADOS por ambiente, e nunca
 *   é devolvido nem registrado. Falha de um ambiente não afeta o outro.
 * - Nenhum console.log: não registrar segredos, tokens, corpos ou headers.
 * - Erros do Santander são devolvidos só como diagnóstico sanitizado e truncado;
 *   o corpo bruto nunca é devolvido inteiro.
 * - Redirecionamentos automáticos são bloqueados (redirect: "manual").
 */

// --- Destinos fixos: Sandbox ---
const SANTANDER_TOKEN_URL = 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'
const SANTANDER_BILLS_URL =
  'https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills'
const SANTANDER_BILL_DETAIL_URL =
  'https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills/'
const SANTANDER_PROD_BILL_DETAIL_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/bills/'
// --- Destinos fixos: Produção (Etapa 04) ---
const SANTANDER_PROD_TOKEN_URL = 'https://trust-open.api.santander.com.br/auth/oauth/v2/token'
const SANTANDER_PROD_BILLS_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/bills'
// --- Etapa 06: segunda via OFICIAL em PDF (POST /bills/{bill_id}/bank_slips) ---
const SANTANDER_PROD_BILL_PDF_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/bills/'

const ROUTE_TOKEN = '/auth/token'
const ROUTE_BILLS = '/bills'
const ROUTE_BILL_DETAIL = '/bill-detail'
const ROUTE_PROD_TOKEN = '/production/auth/token'
const ROUTE_PROD_BILLS = '/production/bills'
const ROUTE_PROD_BILL_DETAIL = '/production/bill-detail'
const ROUTE_PROD_BILL_PDF = '/production/bill-pdf'

// Renova o token 60 segundos antes de expirar.
const REFRESH_MARGIN_MS = 60_000
// Limites de tamanho do diagnóstico devolvido ao chamador.
const MAX_BODY_CHARS = 2000
const MAX_MESSAGE_CHARS = 200
// Headers de rastreamento plausíveis, na ordem de preferência.
const TRACE_HEADERS = [
  'x-trace-id',
  'x-request-id',
  'request-id',
  'x-correlation-id',
  'traceparent',
  'cf-ray',
]
// OpenAPI 3.0.3 oficial (schema BankNumber): string, pattern ^[0-9]{1,13}$ —
// 1 a 13 dígitos, zeros à esquerda PRESERVADOS, nunca convertido para inteiro.
// O DV com separador ("000000002533-0") é aceito no lado Skip: só o separador
// de apresentação "-" é removido antes de chegar aqui.
const BANK_NUMBER_PATTERN = /^\d{1,13}$/
// Produção usa o MESMO schema oficial BankNumber (1 a 13 dígitos).
const BANK_NUMBER_PROD_PATTERN = /^\d{1,13}$/
const BENEFICIARY_CODE_PATTERN = /^\d{1,9}$/
// Etapa 06: validação de segurança do link do PDF — somente https + domínio
// oficial do Santander. Nada fora disso é repassado ao backend.
const PDF_LINK_ALLOWED_SUFFIX = '.santander.com.br'

// --- Cache em memória, SEPARADO por ambiente (nada compartilhado) ---
// Sandbox: vive apenas enquanto a instância do Worker estiver ativa.
let cachedToken = null // { value: string, expiresAtMs: number }
let pendingRequest = null // evita várias chamadas simultâneas ao Santander Sandbox
// Produção (Etapa 04): cache independente; falha de produção não afeta o Sandbox.
let cachedProdToken = null
let pendingProdRequest = null

// ==========================================================================
// ETAPA 06 — Segunda via OFICIAL em PDF (Produção)
// Operação oficial (OpenAPI 3.0.3): POST /bills/{bill_id}/bank_slips
//   - bill_id = BillIdPDF = "<BankNumber>.<BeneficiaryCode>" (ordem INVERTIDA
//     em relação à consulta detalhada, que usa BeneficiaryCode.BankNumber).
//   - corpo: { "payerDocumentNumber": <integer/int64, maxLength 15> }.
// O Worker NÃO baixa nem reconstrói o PDF: valida o link retornado (https +
// domínio oficial Santander) e o repassa ao backend Skip, que o entrega ao
// painel. Nenhum token/credencial aparece em respostas ou erros.
// ==========================================================================
async function handleProdBillPdf(request, env) {
  const startedAt = Date.now()

  let body = null
  try {
    body = await request.json()
  } catch {
    body = null
  }
  const bankNumber = String((body && (body.bankNumber || body.bank_number)) || '').trim()
  const beneficiaryCode = String(
    (body && (body.beneficiaryCode || body.beneficiary_code)) || '',
  ).trim()
  const payerDocument = String(
    (body && (body.payerDocumentNumber || body.payer_document_number)) || '',
  ).trim()

  if (!BANK_NUMBER_PROD_PATTERN.test(bankNumber)) {
    return json(
      {
        ok: false,
        error_stage: 'validation',
        error:
          'Parâmetro bankNumber inválido: informe o Nosso Número em dígitos, de 1 a 13 posições (ex.: 0000000024350).',
      },
      400,
    )
  }
  if (!BENEFICIARY_CODE_PATTERN.test(beneficiaryCode)) {
    return json(
      {
        ok: false,
        error_stage: 'validation',
        error: 'Parâmetro beneficiaryCode inválido: informe o convênio em dígitos.',
      },
      400,
    )
  }
  // CPF 11 ou CNPJ 14 dígitos; aceita o CNPJ de 15 posições com zero residual à
  // esquerda devolvido pela consulta — o backend Skip normaliza antes de chamar.
  if (!(/^\d{11}$/.test(payerDocument) || /^\d{14,15}$/.test(payerDocument))) {
    return json(
      {
        ok: false,
        error_stage: 'validation',
        error:
          'Parâmetro payerDocumentNumber inválido: informe o CPF (11) ou CNPJ (14) do pagador, somente dígitos.',
      },
      400,
    )
  }

  // Garante o Access Token de Produção (mesmo fluxo interno da /production/auth/token).
  const tokenOutcome = await getProdTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  // BillIdPDF do OpenAPI: BankNumber.BeneficiaryCode (NÃO BeneficiaryCode.BankNumber).
  const billIdPdf = bankNumber + '.' + beneficiaryCode
  const target = SANTANDER_PROD_BILL_PDF_URL + encodeURIComponent(billIdPdf) + '/bank_slips'

  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(target, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cachedProdToken.value,
        'X-Application-Key': env.SANTANDER_PROD_CLIENT_ID,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      // payerDocumentNumber é integer/int64 (maxLength 15) no OpenAPI oficial.
      body: JSON.stringify({ payerDocumentNumber: Number(payerDocument) }),
      redirect: 'manual',
    })
  } catch (err) {
    return json(
      {
        ok: false,
        http_status: null,
        error_stage: 'transport',
        error: 'Falha de transporte TLS com o Santander (sem resposta HTTP).',
        transport_message: sanitize(err && err.message, env),
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  const base = {
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'redirect',
        error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
        location_host: locationHost(upstream.headers.get('location')),
      },
      502,
    )
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander recusou a solicitação do PDF (HTTP ${httpStatus}).`,
        ...details,
      },
      502,
    )
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'response',
        error: 'Resposta da solicitação de PDF do Santander não é JSON válido.',
      },
      502,
    )
  }

  // O Santander devolve o link oficial do PDF (campo "link" do schema de resposta).
  const link = typeof data.link === 'string' ? data.link.trim() : ''
  if (!link) {
    return json(
      {
        ok: false,
        http_status: httpStatus,
        ...base,
        error_stage: 'response',
        error: 'O Santander respondeu sem o campo link do PDF.',
      },
      502,
    )
  }

  // Validação de segurança do link: somente https + domínio oficial Santander.
  let parsed = null
  try {
    parsed = new URL(link)
  } catch {
    parsed = null
  }
  const hostOk =
    parsed &&
    parsed.protocol === 'https:' &&
    (parsed.hostname === 'santander.com.br' || parsed.hostname.endsWith(PDF_LINK_ALLOWED_SUFFIX))
  if (!hostOk) {
    return json(
      {
        ok: false,
        http_status: httpStatus,
        ...base,
        error_stage: 'security',
        error:
          'O link do PDF retornado falhou na validação de segurança (domínio oficial Santander/https) e não será repassado.',
      },
      502,
    )
  }

  return json(
    {
      ok: true,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      link: link,
      link_host: parsed.hostname,
      generated_at: new Date().toISOString(),
    },
    200,
  )
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    // --- Rota 1: POST /auth/token (homologada; preservada sem alterações) ---
    if (url.pathname === ROUTE_TOKEN) {
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'POST' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      const result = await getTokenStatus(env)
      return json(result.body, result.status)
    }

    // --- Rota 2: GET /bills?beneficiaryCode=&bankNumber= (homologada; preservada) ---
    if (url.pathname === ROUTE_BILLS) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleBillConsult(url, env)
    }

    // --- Rota 2b: GET /bill-detail?billId=&tipoConsulta=bankslip (v0.0.13) ---
    if (url.pathname === ROUTE_BILL_DETAIL) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleBillDetail(
        url,
        env,
        SANTANDER_BILL_DETAIL_URL,
        env.SANTANDER_CLIENT_ID,
        'sandbox',
      )
    }

    // --- Rota 3: POST /production/auth/token (Etapa 04) ---
    if (url.pathname === ROUTE_PROD_TOKEN) {
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'POST' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      const result = await getProdTokenStatus(env)
      return json(result.body, result.status)
    }

    // --- Rota 4: GET /production/bills?beneficiaryCode=&bankNumber= (Etapa 04) ---
    if (url.pathname === ROUTE_PROD_BILLS) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleProdBillConsult(url, env)
    }

    // --- Rota 4b: GET /production/bill-detail?billId=&tipoConsulta=bankslip (v0.0.13) ---
    if (url.pathname === ROUTE_PROD_BILL_DETAIL) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleBillDetail(
        url,
        env,
        SANTANDER_PROD_BILL_DETAIL_URL,
        env.SANTANDER_PROD_CLIENT_ID,
        'production',
      )
    }

    // --- Rota 5: POST /production/bill-pdf (Etapa 06) — segunda via oficial em PDF ---
    if (url.pathname === ROUTE_PROD_BILL_PDF) {
      if (request.method !== 'POST') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'POST' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleProdBillPdf(request, env)
    }

    return json({ ok: false, error: 'Não encontrado.' }, 404)
  },
}

/** Confere "Authorization: Bearer <SANTANDER_GATEWAY_TOKEN>" em tempo constante. */
async function isAuthorized(request, env) {
  const expected = env.SANTANDER_GATEWAY_TOKEN
  const header = request.headers.get('Authorization') || ''
  if (!expected || !header.startsWith('Bearer ')) return false
  return safeEqual(header.slice('Bearer '.length), expected)
}

async function sha256(text) {
  const data = new TextEncoder().encode(text)
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

/** Compara dois textos sem vazar tempo: ambos são resumidos para o mesmo tamanho. */
async function safeEqual(a, b) {
  const [hashA, hashB] = await Promise.all([sha256(a), sha256(b)])
  return crypto.subtle.timingSafeEqual(hashA, hashB)
}

// ==========================================================================
// SANDBOX (homologado — código preservado sem alterações de comportamento)
// ==========================================================================

/** Consulta individual de boleto: GET /bills?beneficiaryCode=&bankNumber= */
async function handleBillConsult(url, env) {
  const beneficiaryCode = (url.searchParams.get('beneficiaryCode') || '').trim()
  const bankNumber = (url.searchParams.get('bankNumber') || '').trim()

  if (!beneficiaryCode || !BENEFICIARY_CODE_PATTERN.test(beneficiaryCode)) {
    return json(
      { ok: false, error: 'Parâmetro beneficiaryCode inválido: informe o convênio em dígitos.' },
      400,
    )
  }
  if (!bankNumber || !BANK_NUMBER_PATTERN.test(bankNumber)) {
    return json(
      {
        ok: false,
        error:
          'Parâmetro bankNumber inválido: informe o Nosso Número em dígitos, de 1 a 13 posições (ex.: 0000000024350).',
      },
      400,
    )
  }

  // Garante o Access Token (mesmo fluxo interno da /auth/token), sem devolvê-lo.
  const tokenOutcome = await getTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    // Falha de autenticação: devolve o diagnóstico sanitizado de /auth/token.
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  const target =
    SANTANDER_BILLS_URL +
    '?beneficiaryCode=' +
    encodeURIComponent(beneficiaryCode) +
    '&bankNumber=' +
    encodeURIComponent(bankNumber)

  const startedAt = Date.now()
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(target, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + cachedToken.value,
        'X-Application-Key': env.SANTANDER_CLIENT_ID,
        Accept: 'application/json',
      },
      redirect: 'manual',
    })
  } catch (err) {
    // Sem Response possível: devolve JSON sanitizado (falha de transporte TLS/rede).
    return json(
      {
        ok: false,
        http_status: null,
        error_stage: 'transport',
        error: 'Falha de transporte TLS com o Santander (sem resposta HTTP).',
        transport_message: sanitize(err && err.message, env),
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  const base = {
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    content_type: sanitize(upstream.headers.get('content-type') || undefined, env),
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    // Redirecionamento bloqueado: resposta JSON sanitizada (só o host do Location).
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'redirect',
        error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
        location_host: locationHost(upstream.headers.get('location')),
      },
      502,
    )
  }

  if (httpStatus === 404) {
    // Boleto não encontrado no convênio.
    return json(
      {
        ok: false,
        error_stage: 'http',
        http_status: 404,
        error: 'Boleto não encontrado para o convênio e Nosso Número informados.',
        ...base,
      },
      404,
    )
  }

  if (!upstream.ok) {
    // Erros HTTP do Santander (400/401/403/500 etc.): JSON estruturado e sanitizado.
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander recusou a consulta (HTTP ${httpStatus}).`,
        ...details,
      },
      502,
    )
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    // 2xx do Santander com corpo não-JSON: resposta estruturada, sem corpo bruto.
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'response',
        error: 'Resposta da consulta do Santander não é JSON válido.',
      },
      502,
    )
  }

  // Devolve a resposta do Santander sem filtros que possam ocultar dados:
  // o backend Skip é quem sanitiza antes de entregar ao frontend.
  return json(
    {
      ok: true,
      error_stage: null,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      bill: data,
    },
    200,
  )
}

/** Retorna apenas status e validade do token — nunca o próprio token. */
async function getTokenStatus(env) {
  if (!cachedToken || Date.now() >= cachedToken.expiresAtMs - REFRESH_MARGIN_MS) {
    const outcome = await requestNewToken(env)
    if (!outcome.ok) {
      return { status: outcome.gateway_status, body: outcome.body }
    }
    cachedToken = outcome.token
    return {
      status: 200,
      body: {
        ok: true,
        http_status: outcome.http_status,
        expires_at: new Date(cachedToken.expiresAtMs).toISOString(),
        expires_in_seconds: Math.max(0, Math.floor((cachedToken.expiresAtMs - Date.now()) / 1000)),
      },
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      http_status: 200,
      expires_at: new Date(cachedToken.expiresAtMs).toISOString(),
      expires_in_seconds: Math.max(0, Math.floor((cachedToken.expiresAtMs - Date.now()) / 1000)),
    },
  }
}

/** Garante uma única chamada ao Santander Sandbox por vez. */
function requestNewToken(env) {
  if (!pendingRequest) {
    pendingRequest = fetchNewToken(env).finally(() => {
      pendingRequest = null
    })
  }
  return pendingRequest
}

async function fetchNewToken(env) {
  if (!env.SANTANDER_CLIENT_ID || !env.SANTANDER_CLIENT_SECRET) {
    return failure(500, {
      error_stage: 'config',
      error: 'Credenciais do Santander não configuradas no Worker.',
    })
  }

  const form = new URLSearchParams()
  form.set('client_id', env.SANTANDER_CLIENT_ID)
  form.set('client_secret', env.SANTANDER_CLIENT_SECRET)
  form.set('grant_type', 'client_credentials')

  const startedAt = Date.now()
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(SANTANDER_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      // Não seguir redirecionamentos: um 3xx do Santander é reportado como diagnóstico.
      redirect: 'manual',
    })
  } catch (err) {
    // Sem resposta HTTP: falha de transporte (handshake TLS, certificado, binding ou rede).
    return failure(502, {
      error_stage: 'transport',
      error:
        'Falha de transporte TLS com o Santander (sem resposta HTTP). Verifique o certificado mTLS e o binding.',
      transport_message: sanitize(err && err.message, env),
      elapsed_ms: Date.now() - startedAt,
    })
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  // Diagnóstico comum a qualquer resposta recebida do Santander.
  const base = {
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    content_type: sanitize(upstream.headers.get('content-type') || undefined, env),
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return failure(502, {
      ...base,
      error_stage: 'redirect',
      error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
      location_host: locationHost(upstream.headers.get('location')),
    })
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return failure(502, {
      ...base,
      error_stage: 'http',
      error: `O Santander recusou a autenticação (HTTP ${httpStatus}).`,
      ...details,
    })
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return failure(502, {
      ...base,
      error_stage: 'response',
      error: 'Resposta de autenticação do Santander não é JSON válido.',
    })
  }

  const expiresIn = Number(data && data.expires_in)
  if (
    typeof data?.access_token !== 'string' ||
    !data.access_token ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return failure(502, {
      ...base,
      error_stage: 'response',
      error: 'Resposta de autenticação do Santander sem token válido.',
    })
  }

  return {
    ok: true,
    http_status: httpStatus,
    token: { value: data.access_token, expiresAtMs: Date.now() + expiresIn * 1000 },
  }
}

/** Monta a falha: status do gateway e corpo de diagnóstico (sem segredos). */
function failure(gatewayStatus, fields) {
  return {
    ok: false,
    gateway_status: gatewayStatus,
    body: { ok: false, http_status: null, ...fields },
  }
}

// ==========================================================================
// PRODUÇÃO (Etapa 04) — fluxo espelhado do Sandbox, com secrets exclusivos
// (SANTANDER_PROD_CLIENT_ID / SANTANDER_PROD_CLIENT_SECRET), destinos fixos em
// trust-open.api.santander.com.br e cache de token independente.
// ==========================================================================

/** Retorna apenas status e validade do token de PRODUÇÃO — nunca o próprio token. */
async function getProdTokenStatus(env) {
  if (!cachedProdToken || Date.now() >= cachedProdToken.expiresAtMs - REFRESH_MARGIN_MS) {
    const outcome = await requestNewProdToken(env)
    if (!outcome.ok) {
      return { status: outcome.gateway_status, body: outcome.body }
    }
    cachedProdToken = outcome.token
    return {
      status: 200,
      body: {
        ok: true,
        environment: 'production',
        http_status: outcome.http_status,
        expires_at: new Date(cachedProdToken.expiresAtMs).toISOString(),
        expires_in_seconds: Math.max(
          0,
          Math.floor((cachedProdToken.expiresAtMs - Date.now()) / 1000),
        ),
      },
    }
  }

  return {
    status: 200,
    body: {
      ok: true,
      environment: 'production',
      http_status: 200,
      expires_at: new Date(cachedProdToken.expiresAtMs).toISOString(),
      expires_in_seconds: Math.max(
        0,
        Math.floor((cachedProdToken.expiresAtMs - Date.now()) / 1000),
      ),
    },
  }
}

/** Garante uma única chamada ao Santander de PRODUÇÃO por vez (cache próprio). */
function requestNewProdToken(env) {
  if (!pendingProdRequest) {
    pendingProdRequest = fetchNewProdToken(env).finally(() => {
      pendingProdRequest = null
    })
  }
  return pendingProdRequest
}

async function fetchNewProdToken(env) {
  if (!env.SANTANDER_PROD_CLIENT_ID || !env.SANTANDER_PROD_CLIENT_SECRET) {
    return failure(500, {
      error_stage: 'config',
      environment: 'production',
      error:
        'Credenciais de produção não configuradas no Worker (SANTANDER_PROD_CLIENT_ID / SANTANDER_PROD_CLIENT_SECRET).',
    })
  }

  const form = new URLSearchParams()
  form.set('client_id', env.SANTANDER_PROD_CLIENT_ID)
  form.set('client_secret', env.SANTANDER_PROD_CLIENT_SECRET)
  form.set('grant_type', 'client_credentials')

  const startedAt = Date.now()
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(SANTANDER_PROD_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
      redirect: 'manual',
    })
  } catch (err) {
    return failure(502, {
      error_stage: 'transport',
      environment: 'production',
      error:
        'Falha de transporte TLS com o Santander de produção (sem resposta HTTP). Verifique o certificado mTLS e o binding.',
      transport_message: sanitize(err && err.message, env),
      elapsed_ms: Date.now() - startedAt,
    })
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  const base = {
    environment: 'production',
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    content_type: sanitize(upstream.headers.get('content-type') || undefined, env),
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return failure(502, {
      ...base,
      error_stage: 'redirect',
      error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
      location_host: locationHost(upstream.headers.get('location')),
    })
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return failure(502, {
      ...base,
      error_stage: 'http',
      error: `O Santander de produção recusou a autenticação (HTTP ${httpStatus}).`,
      ...details,
    })
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return failure(502, {
      ...base,
      error_stage: 'response',
      error: 'Resposta de autenticação do Santander de produção não é JSON válido.',
    })
  }

  const expiresIn = Number(data && data.expires_in)
  if (
    typeof data?.access_token !== 'string' ||
    !data.access_token ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return failure(502, {
      ...base,
      error_stage: 'response',
      error: 'Resposta de autenticação de produção do Santander sem token válido.',
    })
  }

  return {
    ok: true,
    http_status: httpStatus,
    token: { value: data.access_token, expiresAtMs: Date.now() + expiresIn * 1000 },
  }
}

/**
 * Consulta individual de boleto em PRODUÇÃO:
 * GET /production/bills?beneficiaryCode=&bankNumber=
 * bankNumber: string de 1 a 13 dígitos (schema BankNumber do OpenAPI oficial),
 * zeros à esquerda preservados; o DV com separador "000000002533-0" é aceito
 * no lado Skip, que envia apenas os dígitos.
 */
async function handleProdBillConsult(url, env) {
  const beneficiaryCode = (url.searchParams.get('beneficiaryCode') || '').trim()
  const bankNumber = (url.searchParams.get('bankNumber') || '').trim()

  if (!beneficiaryCode || !BENEFICIARY_CODE_PATTERN.test(beneficiaryCode)) {
    return json(
      { ok: false, error: 'Parâmetro beneficiaryCode inválido: informe o convênio em dígitos.' },
      400,
    )
  }
  if (!bankNumber || !BANK_NUMBER_PROD_PATTERN.test(bankNumber)) {
    return json(
      {
        ok: false,
        error:
          'Parâmetro bankNumber inválido: informe o Nosso Número em dígitos, de 1 a 13 posições (ex.: 0000000024350).',
      },
      400,
    )
  }

  // Garante o Access Token de PRODUÇÃO (cache separado do Sandbox), sem devolvê-lo.
  const tokenOutcome = await getProdTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  const target =
    SANTANDER_PROD_BILLS_URL +
    '?beneficiaryCode=' +
    encodeURIComponent(beneficiaryCode) +
    '&bankNumber=' +
    encodeURIComponent(bankNumber)

  const startedAt = Date.now()
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(target, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + cachedProdToken.value,
        'X-Application-Key': env.SANTANDER_PROD_CLIENT_ID,
        Accept: 'application/json',
      },
      redirect: 'manual',
    })
  } catch (err) {
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        error_stage: 'transport',
        error: 'Falha de transporte TLS com o Santander de produção (sem resposta HTTP).',
        transport_message: sanitize(err && err.message, env),
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  const base = {
    environment: 'production',
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    content_type: sanitize(upstream.headers.get('content-type') || undefined, env),
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        ...base,
        error_stage: 'redirect',
        error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
        location_host: locationHost(upstream.headers.get('location')),
      },
      502,
    )
  }

  if (httpStatus === 404) {
    return json(
      {
        ok: false,
        environment: 'production',
        error_stage: 'http',
        http_status: 404,
        error: 'Boleto não encontrado para o convênio e Nosso Número informados.',
        ...base,
      },
      404,
    )
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander de produção recusou a consulta (HTTP ${httpStatus}).`,
        ...details,
      },
      502,
    )
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        ...base,
        error_stage: 'response',
        error: 'Resposta da consulta do Santander de produção não é JSON válido.',
      },
      502,
    )
  }

  return json(
    {
      ok: true,
      environment: 'production',
      error_stage: null,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      bill: data,
    },
    200,
  )
}

// ==========================================================================
// Utilitários comuns
// ==========================================================================

/**
 * Consulta detalhada do boleto (v0.0.13, OpenAPI oficial):
 * GET /bills/{bill_id}?tipoConsulta=bankslip
 * O parâmetro BillId do YAML é "<beneficiaryCode>.<bankNumber>" (código do
 * convênio ponto Nosso Número). Fluxo idêntico ao da consulta básica:
 * destino fixo, Access Token interno, env.MTLS_CERT.fetch, redirect manual e
 * erros sanitizados com json(body, status).
 */
async function handleBillDetail(url, env, baseBillUrl, applicationKey, environment) {
  const billId = (url.searchParams.get('billId') || '').trim()
  const consultType = (url.searchParams.get('tipoConsulta') || 'bankslip').trim()

  // BillIdType: maxLength 47, apenas dígitos e ponto ("<BeneficiaryCode>.<BankNumber>").
  if (!billId || !/^\d{1,9}\.\d{1,13}$/.test(billId)) {
    return json(
      {
        ok: false,
        error:
          'Parâmetro billId inválido: informe <convênio>.<Nosso Número> (ex.: 006261558.0000000024350).',
      },
      400,
    )
  }
  if (!/^(default|bankslip|settlement|registry|duplicate)$/.test(consultType)) {
    return json({ ok: false, error: 'Parâmetro tipoConsulta inválido.' }, 400)
  }

  // Garante o Access Token (cache por ambiente), sem devolvê-lo.
  const tokenOutcome =
    environment === 'production' ? await getProdTokenStatus(env) : await getTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  const target =
    baseBillUrl + encodeURIComponent(billId) + '?tipoConsulta=' + encodeURIComponent(consultType)

  const startedAt = Date.now()
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(target, {
      method: 'GET',
      headers: {
        Authorization:
          'Bearer ' + (environment === 'production' ? cachedProdToken.value : cachedToken.value),
        'X-Application-Key': applicationKey,
        Accept: 'application/json',
      },
      redirect: 'manual',
    })
  } catch (err) {
    return json(
      {
        ok: false,
        environment: environment,
        http_status: null,
        error_stage: 'transport',
        error: 'Falha de transporte TLS com o Santander (sem resposta HTTP).',
        transport_message: sanitize(err && err.message, env),
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const httpStatus = upstream.status
  const base = {
    environment: environment,
    bill_id: billId,
    tipo_consulta: consultType,
    http_status: httpStatus,
    elapsed_ms: elapsedMs,
    content_type: sanitize(upstream.headers.get('content-type') || undefined, env),
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'redirect',
        error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
        location_host: locationHost(upstream.headers.get('location')),
      },
      502,
    )
  }

  if (httpStatus === 404) {
    return json(
      {
        ok: false,
        error_stage: 'http',
        http_status: 404,
        error: 'Boleto não encontrado para o bill_id informado.',
        ...base,
      },
      404,
    )
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander recusou a consulta detalhada (HTTP ${httpStatus}).`,
        ...details,
      },
      502,
    )
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'response',
        error: 'Resposta da consulta detalhada do Santander não é JSON válido.',
      },
      502,
    )
  }

  // Devolve a resposta do Santander sem filtros: o backend Skip sanitiza.
  return json(
    {
      ok: true,
      environment: environment,
      error_stage: null,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      bill_id: billId,
      tipo_consulta: consultType,
      bill: data,
    },
    200,
  )
}

/** Lê o corpo de um erro HTTP do Santander e extrai só campos de diagnóstico:
 * código OAuth (error), descrição OAuth (error_description) e uma mensagem curta.
 * O corpo bruto nunca é devolvido.
 */
async function readErrorDetails(upstream, env) {
  let text = ''
  try {
    text = (await upstream.text()).slice(0, MAX_BODY_CHARS)
  } catch {
    return {}
  }

  const looksJson =
    /json/i.test(upstream.headers.get('content-type') || '') || text.trimStart().startsWith('{')
  let parsed = null
  if (looksJson) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }

  if (parsed && typeof parsed === 'object') {
    return {
      oauth_error: sanitize(parsed.error, env),
      oauth_error_description: sanitize(parsed.error_description, env),
      upstream_message: sanitize(
        firstString(
          parsed.error_description,
          parsed.message,
          parsed.detail,
          parsed.errors?.[0]?.message,
          parsed._message,
        ),
        env,
      ),
    }
  }

  return { upstream_message: sanitize(text, env) }
}

/** Primeiro valor que é texto não vazio. */
function firstString(...values) {
  return values.find((v) => typeof v === 'string' && v.trim() !== '')
}

/** Extrai o identificador de rastreamento, se o Santander devolver um header plausível. */
function extractTraceId(headers) {
  for (const name of TRACE_HEADERS) {
    const value = headers.get(name)
    if (value && /^[\w.:-]{1,128}$/.test(value)) {
      return { trace_header: name, trace_id: value }
    }
  }
  return {}
}

/** Apenas o host do Location (sem caminho nem query, que podem carregar dados). */
function locationHost(location) {
  if (!location) return undefined
  try {
    return new URL(location, SANTANDER_TOKEN_URL).host
  } catch {
    return undefined
  }
}

/**
 * Sanitiza um texto vindo do Santander: remove tags HTML, mascara segredos
 * conhecidos (Sandbox E Produção) e padrões de token, remove caracteres de
 * controle e trunca.
 */
function sanitize(value, env) {
  if (typeof value !== 'string') return undefined
  let out = value.replace(/<[^>]*>/g, ' ')
  for (const secret of [
    env?.SANTANDER_CLIENT_ID,
    env?.SANTANDER_CLIENT_SECRET,
    env?.SANTANDER_PROD_CLIENT_ID,
    env?.SANTANDER_PROD_CLIENT_SECRET,
    env?.SANTANDER_GATEWAY_TOKEN,
  ]) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redigido]')
  }
  out = out
    .replace(/Bearer\s+[\w.~+/-]+=*/gi, 'Bearer [redigido]')
    .replace(/(access_token|client_secret|token)["']?\s*[:=]\s*["']?[^"'\s,&}]+/gi, '$1=[redigido]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return out.length > MAX_MESSAGE_CHARS ? `${out.slice(0, MAX_MESSAGE_CHARS)}…` : out
}

/** Resposta JSON: json(body, status, extraHeaders) — status SEMPRE no 2º parâmetro. */
function json(body, status, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}
