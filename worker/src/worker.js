/**
 * MHMIXX BOLETOS — gateway mTLS para o Santander Sandbox (Cloudflare Worker).
 *
 * Função: obter o access token OAuth 2.0 (client_credentials) do Santander
 * Sandbox, passando pelo binding de certificado de cliente (mTLS) env.MTLS_CERT.
 *
 * Regras de segurança:
 * - Nenhum fetch global: a saída ao Santander sempre usa env.MTLS_CERT.fetch.
 * - Destinatário fixo no código (sem proxy genérico, sem URL por parâmetro).
 * - Credenciais só em Secrets do Wrangler (SANTANDER_CLIENT_ID, SANTANDER_CLIENT_SECRET).
 * - O token fica somente em memória e nunca é devolvido nem registrado.
 * - Nenhum console.log: não registrar segredos, tokens, corpos ou headers.
 */

const SANTANDER_TOKEN_URL = 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'
const ROUTE = '/auth/token'
// Renova o token 60 segundos antes de expirar.
const REFRESH_MARGIN_MS = 60_000

// Cache em memória (vive apenas enquanto a instância do Worker estiver ativa).
let cachedToken = null // { value: string, expiresAtMs: number }
let pendingRequest = null // evita várias chamadas simultâneas ao Santander

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname !== ROUTE) {
      return json({ ok: false, error: 'Não encontrado.' }, 404)
    }
    if (request.method !== 'POST') {
      return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'POST' })
    }
    if (!(await isAuthorized(request, env))) {
      return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
    }

    const result = await getTokenStatus(env)
    return json(result.body, result.status)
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

/** Retorna apenas status e validade do token — nunca o próprio token. */
async function getTokenStatus(env) {
  if (!cachedToken || Date.now() >= cachedToken.expiresAtMs - REFRESH_MARGIN_MS) {
    const outcome = await requestNewToken(env)
    if (!outcome.ok) {
      return {
        status: outcome.gateway_status,
        body: { ok: false, http_status: outcome.http_status, error: outcome.error },
      }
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
    return failure(null, 'Credenciais do Santander não configuradas no Worker.', 500)
  }

  const form = new URLSearchParams()
  form.set('client_id', env.SANTANDER_CLIENT_ID)
  form.set('client_secret', env.SANTANDER_CLIENT_SECRET)
  form.set('grant_type', 'client_credentials')

  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(SANTANDER_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    })
  } catch {
    return failure(null, 'Falha de conexão com o Santander pelo gateway mTLS.', 502)
  }

  if (!upstream.ok) {
    return failure(
      upstream.status,
      `O Santander recusou a autenticação (HTTP ${upstream.status}).`,
      502,
    )
  }

  let data
  try {
    data = await upstream.json()
  } catch {
    return failure(upstream.status, 'Resposta de autenticação do Santander não é JSON válido.', 502)
  }

  const expiresIn = Number(data && data.expires_in)
  if (
    typeof data?.access_token !== 'string' ||
    !data.access_token ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return failure(upstream.status, 'Resposta de autenticação do Santander sem token válido.', 502)
  }

  return {
    ok: true,
    http_status: upstream.status,
    token: { value: data.access_token, expiresAtMs: Date.now() + expiresIn * 1000 },
  }
}

function failure(upstreamStatus, error, gatewayStatus) {
  return { ok: false, http_status: upstreamStatus, error, gateway_status: gatewayStatus }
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
