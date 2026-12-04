/**
 * MHMIXX BOLETOS — gateway mTLS para o Santander Sandbox (Cloudflare Worker).
 *
 * Funções:
 * 1. Obter o access token OAuth 2.0 (client_credentials) do Santander Sandbox,
 *    passando pelo binding de certificado de cliente (mTLS) env.MTLS_CERT.
 * 2. Consulta individual de boleto pelo Nosso Número (bankNumber), usando o
 *    mesmo Access Token mantido internamente pelo Worker.
 *
 * Regras de segurança:
 * - Nenhum fetch global: a saída ao Santander sempre usa env.MTLS_CERT.fetch.
 * - Destinatários fixos no código (sem proxy genérico, sem URL por parâmetro).
 * - Credenciais só em Secrets do Wrangler (SANTANDER_CLIENT_ID, SANTANDER_CLIENT_SECRET).
 * - O token fica somente em memória e nunca é devolvido nem registrado.
 * - Nenhum console.log: não registrar segredos, tokens, corpos ou headers.
 * - Erros do Santander são devolvidos só como diagnóstico sanitizado e truncado;
 *   o corpo bruto nunca é devolvido inteiro.
 * - Redirecionamentos automáticos são bloqueados (redirect: "manual").
 */

const SANTANDER_TOKEN_URL = 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'
const SANTANDER_BILLS_URL =
  'https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills'
const ROUTE_TOKEN = '/auth/token'
const ROUTE_BILLS = '/bills'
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
// Sandbox Santander: bankNumber com 8 dígitos (produção aceita até 13).
const BANK_NUMBER_PATTERN = /^\d{1,8}$/
const BENEFICIARY_CODE_PATTERN = /^\d{1,9}$/

// Cache em memória (vive apenas enquanto a instância do Worker estiver ativa).
let cachedToken = null // { value: string, expiresAtMs: number }
let pendingRequest = null // evita várias chamadas simultâneas ao Santander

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

    // --- Rota 2: GET /bills?beneficiaryCode=&bankNumber= (nova, consulta individual) ---
    if (url.pathname === ROUTE_BILLS) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleBillConsult(url, env)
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
          'Parâmetro bankNumber inválido: informe o Nosso Número em dígitos (até 8 no Sandbox).',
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
    return json(502, {
      ok: false,
      http_status: null,
      error_stage: 'transport',
      error: 'Falha de transporte TLS com o Santander (sem resposta HTTP).',
      transport_message: sanitize(err && err.message, env),
      elapsed_ms: Date.now() - startedAt,
    })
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
    return json(502, {
      ok: false,
      http_status: null,
      ...base,
      error_stage: 'redirect',
      error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander.`,
      location_host: locationHost(upstream.headers.get('location')),
    })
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
    return json(502, {
      ok: false,
      http_status: null,
      ...base,
      error_stage: 'http',
      error: `O Santander recusou a consulta (HTTP ${httpStatus}).`,
      ...details,
    })
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    // 2xx do Santander com corpo não-JSON: resposta estruturada, sem corpo bruto.
    return json(502, {
      ok: false,
      http_status: null,
      ...base,
      error_stage: 'response',
      error: 'Resposta da consulta do Santander não é JSON válido.',
    })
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

/** Garante uma única chamada ao Santander por vez. */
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

/**
 * Lê o corpo de um erro HTTP do Santander e extrai só campos de diagnóstico:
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
 * conhecidos e padrões de token, remove caracteres de controle e trunca.
 */
function sanitize(value, env) {
  if (typeof value !== 'string') return undefined
  let out = value.replace(/<[^>]*>/g, ' ')
  for (const secret of [
    env?.SANTANDER_CLIENT_ID,
    env?.SANTANDER_CLIENT_SECRET,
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
