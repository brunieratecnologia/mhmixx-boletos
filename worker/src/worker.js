/**
 * MHMIXX BOLETOS — gateway mTLS para o Santander (Cloudflare Worker).
 *
 * Ambientes: Sandbox (homologado) e Produção (Etapa 04), com caminhos distintos:
 * - Sandbox:    POST /auth/token            GET /bills            GET /bill-detail
 * - Produção:   POST /production/auth/token GET /production/bills GET /production/bill-detail
 *               GET /production/workspaces (v0.0.24, somente leitura)
 *               POST /production/workspaces (v0.0.27, criação ÚNICA e controlada)
 *               GET /production/workspaces/bank-slips (v0.0.28, consulta coletiva)
 *               (v0.0.30: parâmetros opcionais dueDate inicial/final,
 *               paymentDate inicial/final, bankNumber, clientNumber,
 *               _limit e _offset — só os informados são enviados;
 *               diagnóstico 400 com TODAS as validações, sanitização recursiva)
 *               (v0.0.28 re-verificada: QA completo sobre o estado commitado)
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
// --- v0.0.24: consulta SOMENTE-LEITURA de Workspaces de cobrança (Produção) ---
const SANTANDER_PROD_WORKSPACES_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces/'
// --- v0.0.27: criação ÚNICA e controlada de Workspace de cobrança (Produção) ---
const SANTANDER_PROD_WORKSPACES_CREATE_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces'
// --- v0.0.28: consulta COLETIVA de boletos da Workspace (Produção, somente leitura) ---
// Workspace ID FIXO no código (criada em homologação v0.0.27, HTTP 201, status
// ACTIVE): NENHUM parâmetro de workspace é aceito do chamador. O caminho oficial
// é GET /collection_bill_management/v2/workspaces/{workspaceId}/bank_slips.
const WORKSPACE_ID = '65507282-a001-4502-b536-d461d2c6afcb'
const SANTANDER_PROD_WORKSPACE_BANK_SLIPS_URL =
  'https://trust-open.api.santander.com.br/collection_bill_management/v2/workspaces/' +
  WORKSPACE_ID +
  '/bank_slips'

const ROUTE_TOKEN = '/auth/token'
const ROUTE_BILLS = '/bills'
const ROUTE_BILL_DETAIL = '/bill-detail'
const ROUTE_PROD_TOKEN = '/production/auth/token'
const ROUTE_PROD_BILLS = '/production/bills'
const ROUTE_PROD_BILL_DETAIL = '/production/bill-detail'
const ROUTE_PROD_BILL_PDF = '/production/bill-pdf'
const ROUTE_PROD_WORKSPACES = '/production/workspaces'
const ROUTE_PROD_WORKSPACE_BANK_SLIPS = '/production/workspaces/bank-slips'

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
// Etapa 06 (v0.0.20): o Worker BAIXA o PDF imediatamente (o link oficial tem
// validade de CINCO MINUTOS — manual Santander API de Cobrança v2.5, seção 6.5,
// páginas 46/47). O binário (base64) segue para o backend Skip; o link nunca é
// exposto ao painel. Download permitido APENAS para hosts na allowlist abaixo
// (nunca passthrough arbitrário — o destino é validado a cada redirecionamento).
const PDF_DOWNLOAD_ALLOWED_HOSTS = [
  'santander.com.br',
  // Host de armazenamento Azure usado pelo Santander para os PDFs — validado a
  // partir do link REAL retornado em homologação ( MALIBU QUIOSQUE, 0000000024350).
  'santanderbillpdf.blob.core.windows.net',
  // v0.0.22 — host de distribuição de PDF do Santander (link SAS), validado no
  // teste REAL via PowerShell: HTTP 200 do Santander com link de 5 min em
  // cft.santander.com.br (blocked_stage: initial, redirect_count: 0).
  'cft.santander.com.br',
]
// v0.0.22 — cft.santander.com.br adicionado após diagnóstico real. Quando o
// download cai fora da allowlist, o diagnóstico sanitizado reporta o HOSTNAME
// exato bloqueado
// (blocked_host), o estágio (blocked_stage: initial|redirect) e quantos
// redirecionamentos precederam (redirect_count) — nunca a URL nem valores SAS.
const PDF_DOWNLOAD_MAX_BYTES = 5 * 1024 * 1024 // 5 MB — limite conservador do boleto
const PDF_DOWNLOAD_TIMEOUT_MS = 15_000
const PDF_LINK_AUTH_PARAM_NAMES = ['sig', 'se', 'sp', 'sv', 'sr', 'sip', 'spr', 'srt', 'st']
// Armazenamento Azure Blob: erros com corpo XML (Code/Message) em qualquer status.
const STORAGE_ERROR_CODES = [
  'PublicAccessNotPermitted',
  'AuthorizationFailure',
  'AuthenticationFailed',
  'NoAuthenticationInformation',
  'InvalidQueryParameterValue',
  'MissingRequiredQueryParameter',
  'BlobNotFound',
  'AuthorizationPermissionMismatch',
]

// --- Cache em memória, SEPARADO por ambiente (nada compartilhado) ---
// Sandbox: vive apenas enquanto a instância do Worker estiver ativa.
let cachedToken = null // { value: string, expiresAtMs: number }
let pendingRequest = null // evita várias chamadas simultâneas ao Santander Sandbox
// Produção (Etapa 04): cache independente; falha de produção não afeta o Sandbox.
let cachedProdToken = null
let pendingProdRequest = null
// v0.0.27 — trava em memória da criação ÚNICA de Workspace (POST): impede
// criações concorrentes/repetidas dentro da mesma instância do Worker.
let workspaceCreateInFlight = false

// ==========================================================================
// ETAPA 06 — Segunda via OFICIAL em PDF (Produção)
// Operação oficial (OpenAPI 3.0.3): POST /bills/{bill_id}/bank_slips
//   - bill_id = BillIdPDF = "<BankNumber>.<BeneficiaryCode>" (ordem INVERTIDA
//     em relação à consulta detalhada, que usa BeneficiaryCode.BankNumber).
//   - corpo: { "payerDocumentNumber": <integer/int64, maxLength 15> }.
// v0.0.20 — o link devolvido pelo Santander tem validade de CINCO MINUTOS e
// acesso só com os parâmetros de autorização da própria URL (o download
// anônimo devolve "PublicAccessNotPermitted" do Azure Storage). O Worker
// BAIXA o PDF imediatamente após receber o link: segue no máximo 3
// redirecionamentos, cada destino validado na allowlist de hosts, sem
// reescrever a query string (parâmetros SAS intactos) e sem enviar o Access
// Token nem qualquer credencial ao host de armazenamento. O binário volta em
// base64 ao backend Skip; o link nunca é exposto ao painel.
// ==========================================================================

/** Host permitido para o download do PDF (allowlist exata, sem curinga). */
function pdfDownloadHostAllowed(hostname) {
  return PDF_DOWNLOAD_ALLOWED_HOSTS.includes(String(hostname || '').toLowerCase())
}

/** Nomes dos parâmetros de query (sem valores) — para o diagnóstico sanitizado. */
function queryParamNames(url) {
  const names = []
  url.searchParams.forEach((_value, key) => {
    if (!names.includes(key)) names.push(key)
  })
  return names
}

/** Presença de parâmetros SAS conhecidos (sig/se/sp/sv/sr/sip/spr/srt/st). */
function hasAuthorizationParams(url) {
  return PDF_LINK_AUTH_PARAM_NAMES.some((name) => url.searchParams.has(name))
}

/** Corpo é XML de erro de armazenamento? Extrai o código (diagnóstico sanitizado). */
function storageErrorCode(upstream, text) {
  const contentType = String(upstream.headers.get('content-type') || '')
  const startsXml = text.trimStart().startsWith('<')
  if (!/xml/i.test(contentType) && !startsXml) return null
  const match = /<(?:\w+:)?Code>\s*([A-Za-z]+)\s*<\/(?:\w+:)?Code>/.exec(text)
  if (match && STORAGE_ERROR_CODES.includes(match[1])) return match[1]
  return startsXml ? 'StorageErrorXml' : null
}

/**
 * Baixa o PDF do link oficial: no máximo 3 redirecionamentos (Location intacto,
 * incluindo a query string), cada destino validado na allowlist. Nenhum header
 * de autorização é enviado ao host de armazenamento; nenhum dado do link é
 * devolvido (só o diagnóstico sanitizado).
 */
async function downloadBillPdf(link, base) {
  const startedAt = Date.now()
  const diag = {
    link_http_status: null,
    link_content_type: null,
    link_has_query: false,
    link_query_param_names: [],
    link_has_authorization_params: false,
    download_http_status: null,
    download_content_type: null,
    download_bytes: null,
    download_final_host: null,
    download_followed_redirect: false,
    // v0.0.21 — diagnóstico do bloqueio pela allowlist: apenas o HOSTNAME
    // (nunca a URL completa, nem valores de query/parâmetros SAS), em que
    // estágio o bloqueio ocorreu e quantos redirecionamentos precederam.
    blocked_host: null,
    blocked_stage: null, // 'initial' | 'redirect' | null
    redirect_count: 0,
    storage_error_code: null,
    // v0.0.23 — validação de conteúdo do PDF: assinatura %PDF- e Content-Type
    // de origem normalizado (application/pdf | application/octet-stream).
    pdf_signature_ok: null,
    content_type_ok: null,
    original_content_type: null,
    normalized_content_type: null,
    elapsed_ms: null,
  }

  let current = link
  try {
    const firstUrl = new URL(current)
    diag.link_has_query = firstUrl.search.length > 0
    diag.link_query_param_names = queryParamNames(firstUrl)
    diag.link_has_authorization_params = hasAuthorizationParams(firstUrl)
  } catch {
    return { error: 'O link do PDF retornado é inválido.', diag }
  }
  if (!pdfDownloadHostAllowed(new URL(current).hostname)) {
    // v0.0.21 — bloqueio no ENDEREÇO INICIAL: hostname exato no diagnóstico
    // (sem caminho, query ou valor de parâmetro SAS).
    diag.blocked_host = new URL(current).hostname
    diag.blocked_stage = 'initial'
    return {
      error:
        'O link do PDF aponta para um host fora da allowlist (' +
        diag.blocked_host +
        ') e o download foi bloqueado.',
      diag,
    }
  }

  for (let hop = 0; hop < 4; hop++) {
    let url = null
    try {
      url = new URL(current)
    } catch {
      return { error: 'URL de download inválida.', diag }
    }
    if (url.protocol !== 'https:' || !pdfDownloadHostAllowed(url.hostname)) {
      // v0.0.21 — bloqueio em REDIRECIONAMENTO: hostname exato, estágio e
      // quantos saltos válidos precederam o bloqueio (sem URL nem valores SAS).
      diag.blocked_host = url.hostname
      diag.blocked_stage = 'redirect'
      diag.redirect_count = hop
      return {
        error:
          'Destino de download fora da allowlist de hosts oficiais (' +
          url.hostname +
          ') — bloqueado.',
        diag,
      }
    }

    let upstream = null
    try {
      upstream = await fetch(url.toString(), {
        method: 'GET',
        headers: { Accept: 'application/pdf' },
        redirect: 'manual',
        signal: AbortSignal.timeout(PDF_DOWNLOAD_TIMEOUT_MS),
      })
    } catch {
      return { error: 'Falha de transporte ao baixar o PDF (sem resposta HTTP).', diag }
    }

    const status = upstream.status
    const contentType = upstream.headers.get('content-type') || ''
    if (hop === 0) {
      diag.link_http_status = status
      diag.link_content_type = sanitize(contentType || undefined) || null
    }

    if (status >= 300 && status < 400) {
      const location = upstream.headers.get('location')
      if (!location) {
        return { error: `Redirecionamento HTTP ${status} sem Location.`, diag }
      }
      // Location relativo resolvido CONTRA a URL atual; query preservada.
      try {
        current = new URL(location, url).toString()
      } catch {
        return { error: `Location de redirecionamento HTTP ${status} inválido.`, diag }
      }
      diag.download_followed_redirect = true
      try {
        upstream.body && upstream.body.cancel()
      } catch {}
      continue
    }

    diag.download_http_status = status
    diag.download_content_type = sanitize(contentType || undefined) || null
    diag.download_final_host = url.hostname

    // Corpo lido com teto: 1 byte além do limite indica PDF grande demais.
    const buffer = await upstream.arrayBuffer()
    if (buffer.byteLength > PDF_DOWNLOAD_MAX_BYTES) {
      return { error: 'O PDF excede o tamanho máximo aceito (5 MB).', diag }
    }
    diag.download_bytes = buffer.byteLength
    diag.elapsed_ms = Date.now() - startedAt

    if (status < 200 || status >= 300) {
      let text = ''
      try {
        text = new TextDecoder().decode(buffer).slice(0, MAX_BODY_CHARS)
      } catch {
        text = ''
      }
      diag.storage_error_code = storageErrorCode(upstream, text)
      if (diag.storage_error_code === 'PublicAccessNotPermitted') {
        return {
          error:
            'O armazenamento recusou o download: acesso público não permitido (PublicAccessNotPermitted). A URL veio sem parâmetros de autorização válidos.',
          diag,
        }
      }
      return {
        error:
          `O download do PDF falhou (HTTP ${status})` +
          (diag.storage_error_code ? `: ${diag.storage_error_code}.` : '.'),
        diag,
      }
    }

    // v0.0.23 — aceita Content-Type de origem application/pdf OU
    // application/octet-stream. A assinatura %PDF- (5 bytes) é OBRIGATÓRIA:
    // XML/HTML/JSON de erro ou binário sem assinatura são rejeitados.
    // O tipo devolvido ao backend é sempre o normalizado application/pdf,
    // e só depois de validar o conteúdo binário.
    const bytes = new Uint8Array(buffer)
    const pdfSignatureOk =
      bytes.length >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d // %PDF-
    const originalMime = contentType.split(';')[0].trim().toLowerCase()
    const contentTypeOk =
      originalMime === 'application/pdf' || originalMime === 'application/octet-stream'
    diag.pdf_signature_ok = pdfSignatureOk
    diag.content_type_ok = contentTypeOk
    diag.original_content_type = sanitize(originalMime || undefined) || null
    diag.normalized_content_type = pdfSignatureOk && contentTypeOk ? 'application/pdf' : null
    if (!pdfSignatureOk || !contentTypeOk) {
      diag.storage_error_code = storageErrorCode(
        upstream,
        new TextDecoder().decode(buffer).slice(0, MAX_BODY_CHARS),
      )
      return {
        error: diag.storage_error_code
          ? `O armazenamento devolveu um erro em vez do PDF (${diag.storage_error_code}).`
          : !contentTypeOk
            ? 'O arquivo baixado não é um PDF válido (Content-Type de origem não aceito: ' +
              (diag.original_content_type || 'ausente') +
              ').'
            : 'O arquivo baixado não é um PDF válido (assinatura %PDF- ausente).',
        diag,
      }
    }

    return {
      ok: true,
      content_base64: btoa(
        Array.from(bytes)
          .map((b) => String.fromCharCode(b))
          .join(''),
      ),
      size_bytes: bytes.length,
      content_type: 'application/pdf',
      diag,
    }
  }
  return { error: 'Número máximo de redirecionamentos excedido no download do PDF.', diag }
}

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

  // Validação de segurança do link: somente https + domínio oficial Santander
  // (allowlist de hosts — mesma regra da etapa anterior, preservada).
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

  // v0.0.20 — Baixa o PDF IMEDIATAMENTE (o link oficial tem validade de 5
  // minutos e o download anônimo no armazenamento Azure devolve
  // PublicAccessNotPermitted). Allowlist de hosts a cada salto; query string
  // (parâmetros SAS) preservada; nenhuma credencial enviada ao armazenamento.
  const download = await downloadBillPdf(link, base)
  if (!download || download.ok !== true) {
    return json(
      {
        ok: false,
        http_status: httpStatus,
        ...base,
        error_stage: 'download',
        error: (download && download.error) || 'Falha no download do PDF.',
        download: (download && download.diag) || null,
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  return json(
    {
      ok: true,
      http_status: httpStatus,
      elapsed_ms: Date.now() - startedAt,
      content_base64: download.content_base64,
      size_bytes: download.size_bytes,
      content_type: download.content_type,
      generated_at: new Date().toISOString(),
      link_host: parsed.hostname,
      download: download.diag,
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

    // --- Rota 6 (v0.0.24): GET /production/workspaces — consulta SOMENTE-LEITURA ---
    // --- Rota 7 (v0.0.27): POST /production/workspaces — criação ÚNICA controlada ---
    if (url.pathname === ROUTE_PROD_WORKSPACES) {
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      if (request.method === 'GET') {
        return handleProdWorkspaces(env)
      }
      if (request.method === 'POST') {
        return handleProdWorkspaceCreate(request, env)
      }
      return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET, POST' })
    }

    // --- Rota 8 (v0.0.28): GET /production/workspaces/bank-slips — consulta
    // --- COLETIVA de boletos da Workspace 65507282 (somente leitura).
    if (url.pathname === ROUTE_PROD_WORKSPACE_BANK_SLIPS) {
      if (request.method !== 'GET') {
        return json({ ok: false, error: 'Método não permitido.' }, 405, { Allow: 'GET' })
      }
      if (!(await isAuthorized(request, env))) {
        return json({ ok: false, error: 'Não autorizado.' }, 401, { 'WWW-Authenticate': 'Bearer' })
      }
      return handleProdWorkspaceBankSlips(url, env)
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
// v0.0.24 — Consulta SOMENTE-LEITURA de Workspaces de cobrança (Produção)
// Consumo oficial: GET /collection_bill_management/v2/workspaces/ em
// trust-open.api.santander.com.br. Sem corpo, sem parâmetros, sem criação,
// alteração ou exclusão — descobre apenas se existe Workspace vinculada ao
// convênio 006261558. Mesma autenticação interna (cachedProdToken), mesmo mTLS
// (env.MTLS_CERT.fetch), mesmo header X-Application-Key (Client ID de
// produção). Diagnóstico sanitizado: só status HTTP, duração, Content-Type e
// headers de rastreamento — nunca token, secrets, Client ID ou URL completa.
// ==========================================================================

/** Consulta de Workspaces em PRODUÇÃO (leitura apenas; nada é criado/alterado). */
async function handleProdWorkspaces(env) {
  const startedAt = Date.now()

  // Garante o Access Token de PRODUÇÃO (mesmo fluxo e cache da /production/auth/token).
  const tokenOutcome = await getProdTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(SANTANDER_PROD_WORKSPACES_URL, {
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
  // Diagnóstico genérico da resposta: apenas tipos, sem dados sensíveis.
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

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander de produção recusou a consulta de Workspaces (HTTP ${httpStatus}).`,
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
        error: 'Resposta da consulta de Workspaces do Santander não é JSON válido.',
      },
      502,
    )
  }

  // A resposta do Santander é devolvida íntegra (somente leitura): o backend
  // Skip é quem sanitiza antes de entregar ao frontend.
  return json(
    {
      ok: true,
      environment: 'production',
      error_stage: null,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      workspaces: data,
    },
    200,
  )
}

// ==========================================================================
// v0.0.27 — Criação ÚNICA e controlada de Workspace de cobrança (Produção)
// Operação oficial (manual "API de Cobrança" v2.2, seção 5.3.1): POST
// /collection_bill_management/v2/workspaces em trust-open.api.santander.com.br.
// - O campo `id` (UUID) é OPCIONAL na especificação oficial: quando omitido, o
//   Santander gera e devolve o código de identificação na response. Por isso o
//   Worker NÃO gera UUID — a guarda contra duplicidade é a checagem prévia do
//   GET de Workspaces (mesma lógica da rota v0.0.24, reusada) + trava em
//   memória (workspaceCreateInFlight).
// - Payload FIXO (formato do RequestWorkspaceExample oficial): type "BILLING",
//   description "MHMIXX BOLETOS", covenants [{ code: "006261558" }] e webhooks
//   de boleto/pix DESATIVADOS. webhookURL NÃO é configurado e NENHUM parâmetro
//   bancário do chamador é aceito (o corpo só pode trazer { "confirm": true }).
// - Confirmação obrigatória: sem { "confirm": true } a rota responde 400 e
//   NÃO chama o Santander.
// - SEM retentativa automática do POST: em timeout/transporte a resposta traz
//   diagnóstico e instrui a RECONSULTAR GET /production/workspaces antes de
//   qualquer nova tentativa (a criação pode ter ocorrido no Santander).
// - A rota só expõe a capacidade: a execução real é MANUAL, pelo responsável.
// ==========================================================================

// Convênio ÚNICO autorizado a ter Workspace — hardcode, nunca do chamador.
const WORKSPACE_COVENANT_CODE = '006261558'
const WORKSPACE_DESCRIPTION = 'MHMIXX BOLETOS'
// Timeout ÚNICO do POST ao Santander (uma tentativa, sem retentativa).
const WORKSPACE_CREATE_TIMEOUT_MS = 30_000
// Chaves plausíveis do identificador da Workspace na resposta oficial.
const WORKSPACE_ID_KEYS = ['id', 'Id', 'ID', 'workspaceId', 'workspace_id', 'WorkspaceId']

/** Payload fixo do RequestWorkspaceExample (sem webhookURL; webhooks off). */
function buildWorkspacePayload() {
  return {
    type: 'BILLING',
    description: WORKSPACE_DESCRIPTION,
    covenants: [{ code: WORKSPACE_COVENANT_CODE }],
    bankSlipBillingWebhookActive: false,
    pixBillingWebhookActive: false,
  }
}

/**
 * Procura, em qualquer nível da resposta do GET de Workspaces, um objeto cujo
 * array `covenants` contenha o convênio autorizado (comparação como texto).
 */
function findWorkspaceByCovenant(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findWorkspaceByCovenant(item, depth + 1)
      if (found) return found
    }
    return null
  }
  const covenants = value.covenants
  if (Array.isArray(covenants)) {
    const hit = covenants.some((covenant) => {
      if (!covenant || typeof covenant !== 'object') return false
      return String(covenant.code ?? '').trim() === WORKSPACE_COVENANT_CODE
    })
    if (hit) return value
  }
  for (const key of Object.keys(value)) {
    const found = findWorkspaceByCovenant(value[key], depth + 1)
    if (found) return found
  }
  return null
}

/** Identificador da Workspace na resposta oficial (menor profundidade, BFS). */
function extractWorkspaceId(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractWorkspaceId(item, depth + 1)
      if (found !== null) return found
    }
    return null
  }
  for (const key of WORKSPACE_ID_KEYS) {
    const candidate = value[key]
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
  }
  for (const key of Object.keys(value)) {
    const found = extractWorkspaceId(value[key], depth + 1)
    if (found !== null) return found
  }
  return null
}

/**
 * Roteia o POST /production/workspaces (v0.0.27): exige a confirmação explícita
 * { "confirm": true } (sem isso, erro SEM chamar o Santander) e garante uma
 * única criação por vez na instância do Worker (trava em memória).
 */
async function handleProdWorkspaceCreate(request, env) {
  const startedAt = Date.now()

  let body = null
  try {
    body = await request.json()
  } catch {
    body = null
  }

  if (!body || body.confirm !== true) {
    return json(
      {
        ok: false,
        environment: 'production',
        error_stage: 'confirmation',
        covenant: WORKSPACE_COVENANT_CODE,
        error:
          'A criação de Workspace é uma operação ÚNICA e sensível. Para executá-la, envie o corpo {"confirm": true} com o Bearer SANTANDER_GATEWAY_TOKEN. Nada foi enviado ao Santander.',
      },
      400,
    )
  }

  if (workspaceCreateInFlight) {
    return json(
      {
        ok: false,
        environment: 'production',
        error_stage: 'busy',
        covenant: WORKSPACE_COVENANT_CODE,
        error:
          'Já existe uma criação de Workspace em andamento nesta instância do Worker. Aguarde e RECONSULTE GET /production/workspaces antes de tentar novamente.',
      },
      409,
    )
  }

  workspaceCreateInFlight = true
  try {
    return await createWorkspaceOnce(env, startedAt)
  } finally {
    workspaceCreateInFlight = false
  }
}

/** Execução única: checagem prévia obrigatória + POST com payload fixo. */
async function createWorkspaceOnce(env, startedAt) {
  // 1. Garante o Access Token de PRODUÇÃO (mesmo fluxo e cache homologados).
  const tokenOutcome = await getProdTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  // 2. Checagem prévia OBRIGATÓRIA — reusa a lógica da rota GET (v0.0.24).
  //    Se já houver Workspace do convênio autorizado, NÃO cria outra.
  const existingResponse = await handleProdWorkspaces(env)
  let existingBody = null
  try {
    existingBody = await existingResponse.json()
  } catch {
    existingBody = null
  }
  if (!existingResponse.ok || !existingBody || existingBody.ok !== true) {
    return json(
      {
        ok: false,
        environment: 'production',
        error_stage: 'precheck',
        covenant: WORKSPACE_COVENANT_CODE,
        precheck: existingBody || null,
        error:
          'A checagem prévia de Workspaces falhou; nada foi criado. RECONSULTE GET /production/workspaces antes de tentar novamente.',
        elapsed_ms: Date.now() - startedAt,
      },
      existingResponse.status || 502,
    )
  }

  const existing = findWorkspaceByCovenant(existingBody.workspaces)
  if (existing) {
    return json(
      {
        ok: true,
        environment: 'production',
        created: false,
        already_exists: true,
        error_stage: null,
        http_status: existingBody.http_status ?? 200,
        workspace_id: extractWorkspaceId(existing),
        covenant: WORKSPACE_COVENANT_CODE,
        elapsed_ms: Date.now() - startedAt,
        message:
          'Workspace já existente para o convênio ' +
          WORKSPACE_COVENANT_CODE +
          ' — nada foi criado.',
      },
      200,
    )
  }

  // 3. POST ÚNICO ao Santander — payload fixo, sem dados do chamador, SEM
  //    retentativa automática.
  let upstream
  try {
    upstream = await env.MTLS_CERT.fetch(SANTANDER_PROD_WORKSPACES_CREATE_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cachedProdToken.value,
        'X-Application-Key': env.SANTANDER_PROD_CLIENT_ID,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildWorkspacePayload()),
      redirect: 'manual',
      signal: AbortSignal.timeout(WORKSPACE_CREATE_TIMEOUT_MS),
    })
  } catch (err) {
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        error_stage: 'transport',
        covenant: WORKSPACE_COVENANT_CODE,
        error:
          'Falha de transporte ou timeout ao criar a Workspace (sem resposta HTTP). NÃO houve retentativa automática: RECONSULTE GET /production/workspaces para verificar se a Workspace foi criada antes de tentar novamente.',
        transport_message: sanitize(err && err.message, env),
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  const httpStatus = upstream.status
  const base = {
    environment: 'production',
    covenant: WORKSPACE_COVENANT_CODE,
    http_status: httpStatus,
    ...extractTraceId(upstream.headers),
  }

  if (httpStatus >= 300 && httpStatus < 400) {
    return json(
      {
        ok: false,
        error_stage: 'redirect',
        error: `Redirecionamento HTTP ${httpStatus} bloqueado: o gateway não segue redirecionamentos do Santander. RECONSULTE GET /production/workspaces.`,
        location_host: locationHost(upstream.headers.get('location')),
        ...base,
      },
      502,
    )
  }

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        error_stage: 'http',
        error: `O Santander recusou a criação da Workspace (HTTP ${httpStatus}). NÃO houve retentativa automática: RECONSULTE GET /production/workspaces.`,
        ...details,
        ...base,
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
        error_stage: 'response',
        error:
          'Resposta da criação da Workspace do Santander não é JSON válido. RECONSULTE GET /production/workspaces.',
        ...base,
        elapsed_ms: Date.now() - startedAt,
      },
      502,
    )
  }

  // Resposta resumida e sanitizada: só campos não sensíveis (nunca o corpo
  // bruto, tokens, credenciais ou URL).
  const summary = {
    id: extractWorkspaceId(data),
    type: typeof data?.type === 'string' ? sanitize(data.type, env) || null : null,
    description:
      typeof data?.description === 'string' ? sanitize(data.description, env) || null : null,
    status: typeof data?.status === 'string' ? sanitize(data.status, env) || null : null,
    covenants: Array.isArray(data?.covenants)
      ? data.covenants
          .map((covenant) =>
            covenant && typeof covenant === 'object' && covenant.code != null
              ? String(covenant.code)
              : null,
          )
          .filter(Boolean)
      : [],
  }

  return json(
    {
      ok: true,
      environment: 'production',
      created: true,
      already_exists: false,
      error_stage: null,
      http_status: httpStatus,
      workspace_id: summary.id,
      workspace_status: summary.status,
      covenant: WORKSPACE_COVENANT_CODE,
      workspace: summary,
      elapsed_ms: Date.now() - startedAt,
      note: summary.id
        ? null
        : 'O Santander respondeu ' +
          httpStatus +
          ' sem o id da Workspace. Confirme em GET /production/workspaces.',
    },
    httpStatus,
  )
}

// ==========================================================================
// v0.0.28 → v0.0.30 — Consulta COLETIVA de boletos da Workspace (Produção, só leitura)
// Operação oficial (Santander_API_Cobranca_OpenAPI.txt):
//   GET /collection_bill_management/v2/workspaces/{workspaceId}/bank_slips
// Parâmetros oficiais aceitos (query string) — v0.0.30, TODOS OPCIONAIS exceto
// status. Cada parâmetro é validado SOMENTE quando informado; o que não foi
// informado NÃO é enviado ao Santander (a query string só contém o que chegou):
//   - status              : ATIVO | LIQUIDADO (case-insensitive na entrada;
//                           repassado SEM substituição — ATIVO nunca vira LIQUIDADO;
//                           OBRIGATÓRIO)
//   - dueDateInitial      : YYYY-MM-DD estrito (vencimento inicial)
//   - dueDateFinal        : YYYY-MM-DD estrito (vencimento final; ≥ inicial)
//   - paymentDateInitial  : YYYY-MM-DD estrito (pagamento inicial)
//   - paymentDateFinal    : YYYY-MM-DD estrito (pagamento final; ≥ inicial)
//   - bankNumber          : string (Nosso Número — 1 a 13 dígitos oficiais)
//   - clientNumber        : string (Seu Número)
//   - _limit              : inteiro 1..50
//   - _offset             : inteiro >= 0
// Workspace ID FIXO no código (nenhum parâmetro de workspace é aceito). Mesma
// autenticação interna homologada: cachedProdToken/pendingProdRequest, binding
// mTLS (env.MTLS_CERT.fetch), secrets SANTANDER_PROD_CLIENT_ID/
// SANTANDER_PROD_CLIENT_SECRET e headers Authorization Bearer +
// X-Application-Key. Timeout ÚNICO (AbortSignal.timeout), sem retentativa
// automática. Diagnóstico sanitizado: nunca URL completa, tokens, credenciais
// ou dados pessoais. Paginação e dados do Santander preservados.
// ==========================================================================

// Timeout ÚNICO da chamada GET ao Santander (uma tentativa, sem retentativa).
const WORKSPACE_BANK_SLIPS_TIMEOUT_MS = 30_000
// _limit oficial: entre 1 e 50; _offset não negativo.
const BANK_SLIPS_LIMIT_MIN = 1
const BANK_SLIPS_LIMIT_MAX = 50
// Datas oficiais no formato ISO YYYY-MM-DD ESTRITO (mês 01-12 e dia 01-31,
// validado como data real — ex.: 2026-02-30 é rejeitado).
const BANK_SLIPS_DATE_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
// bankNumber oficial: 1 a 13 dígitos (schema BankNumber).
const BANK_SLIPS_BANK_NUMBER_PATTERN = /^\d{1,13}$/

/** Data YYYY-MM-DD estrita: além do formato, valida mês/dia reais (calendar). */
function isValidBankSlipsDate(value) {
  if (!BANK_SLIPS_DATE_PATTERN.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** Valida e normaliza os parâmetros oficiais da consulta coletiva.
 * v0.0.30: cada parâmetro é validado SOMENTE quando informado; os opcionais
 * voltam como null quando ausentes e não entram na query do Santander. */
function parseBankSlipsParams(url) {
  const raw = (name) => (url.searchParams.get(name) || '').trim()
  const presence = (name) => url.searchParams.has(name) || raw(name) !== ''

  const statusRaw = raw('status')
  if (presence('status') && statusRaw === '') {
    return { error: "Parâmetro status vazio: informe 'ATIVO' ou 'LIQUIDADO'." }
  }
  // OBRIGATÓRIO, case-insensitive, repassado em maiúsculas sem substituição de valor.
  const status = statusRaw.toUpperCase()
  if (!BANK_SLIPS_STATUS_ALLOWED.includes(status)) {
    return {
      error:
        "Parâmetro status inválido: informe 'ATIVO' ou 'LIQUIDADO' (a consulta coletiva oficialmente cobre LIQUIDADO; ATIVO é o teste experimental desta homologação).",
    }
  }

  // Datas: validadas só quando informadas; coerência final ≥ inicial por tipo.
  const dates = {}
  for (const kind of ['dueDate', 'paymentDate']) {
    const initial = raw(kind + 'Initial')
    const final = raw(kind + 'Final')
    if (presence(kind + 'Initial') && initial !== '') {
      if (!isValidBankSlipsDate(initial)) {
        return {
          error: `Parâmetro ${kind}Initial inválido: informe a data no formato YYYY-MM-DD (ex.: 2026-11-28).`,
        }
      }
      dates[kind + 'Initial'] = initial
    }
    if (presence(kind + 'Final') && final !== '') {
      if (!isValidBankSlipsDate(final)) {
        return {
          error: `Parâmetro ${kind}Final inválido: informe a data no formato YYYY-MM-DD (ex.: 2026-12-06).`,
        }
      }
      if (dates[kind + 'Initial'] && final < dates[kind + 'Initial']) {
        return {
          error: `Parâmetros de data inconsistentes: ${kind}Final deve ser maior ou igual a ${kind}Initial.`,
        }
      }
      dates[kind + 'Final'] = final
    }
  }

  // bankNumber e clientNumber: strings opcionais, validadas só quando informadas.
  const bankNumber = raw('bankNumber')
  if (bankNumber !== '' && !BANK_SLIPS_BANK_NUMBER_PATTERN.test(bankNumber)) {
    return {
      error:
        'Parâmetro bankNumber inválido: informe de 1 a 13 dígitos (o Nosso Número completo, com zeros à esquerda — ex.: 0000000024350).',
    }
  }
  const clientNumber = raw('clientNumber')
  if (clientNumber.length > 50) {
    return {
      error: 'Parâmetro clientNumber inválido: máximo de 50 caracteres (Seu Número).',
    }
  }

  // Paginação: validada só quando informada.
  let limit = null
  const limitRaw = raw('_limit')
  if (limitRaw !== '') {
    limit = Number(limitRaw)
    if (
      !/^\d+$/.test(limitRaw) ||
      !Number.isInteger(limit) ||
      limit < BANK_SLIPS_LIMIT_MIN ||
      limit > BANK_SLIPS_LIMIT_MAX
    ) {
      return { error: 'Parâmetro _limit inválido: informe um inteiro entre 1 e 50.' }
    }
  }
  let offset = null
  const offsetRaw = raw('_offset')
  if (offsetRaw !== '') {
    offset = Number(offsetRaw)
    if (!/^\d+$/.test(offsetRaw) || !Number.isInteger(offset) || offset < 0) {
      return { error: 'Parâmetro _offset inválido: informe um inteiro maior ou igual a 0.' }
    }
  }

  return {
    status,
    ...dates,
    bankNumber: bankNumber || null,
    clientNumber: clientNumber || null,
    limit,
    offset,
  }
}

/** Consulta coletiva de boletos da Workspace em PRODUÇÃO (leitura apenas). */
async function handleProdWorkspaceBankSlips(url, env) {
  const startedAt = Date.now()

  const params = parseBankSlipsParams(url)
  if (params.error) {
    return json(
      {
        ok: false,
        environment: 'production',
        error_stage: 'validation',
        workspace_id: WORKSPACE_ID,
        error: params.error,
      },
      400,
    )
  }

  // Garante o Access Token de PRODUÇÃO (mesmo fluxo e cache da /production/auth/token).
  const tokenOutcome = await getProdTokenStatus(env)
  if (!tokenOutcome.body || tokenOutcome.body.ok !== true) {
    return json(
      { ok: false, error_stage: 'token', ...(tokenOutcome.body || {}) },
      tokenOutcome.status || 502,
    )
  }

  // Query string oficial — v0.0.30: só o que foi EFETIVAMENTE informado é
  // enviado ao Santander (nenhum parâmetro vazio/omitido); o Workspace ID é
  // FIXO no código (nada do chamador entra no destino).
  const queryEntries = [['status', params.status]]
  for (const key of ['dueDateInitial', 'dueDateFinal', 'paymentDateInitial', 'paymentDateFinal']) {
    if (params[key]) queryEntries.push([key, params[key]])
  }
  if (params.bankNumber) queryEntries.push(['bankNumber', params.bankNumber])
  if (params.clientNumber) queryEntries.push(['clientNumber', params.clientNumber])
  if (params.limit !== null && params.limit !== undefined)
    queryEntries.push(['_limit', String(params.limit)])
  if (params.offset !== null && params.offset !== undefined)
    queryEntries.push(['_offset', String(params.offset)])
  const target =
    SANTANDER_PROD_WORKSPACE_BANK_SLIPS_URL +
    '?' +
    queryEntries.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')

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
      signal: AbortSignal.timeout(WORKSPACE_BANK_SLIPS_TIMEOUT_MS),
    })
  } catch (err) {
    return json(
      {
        ok: false,
        environment: 'production',
        http_status: null,
        error_stage: 'transport',
        error:
          'Falha de transporte ou timeout com o Santander de produção (sem resposta HTTP). NÃO houve retentativa automática.',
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
    workspace_id: WORKSPACE_ID,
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

  if (!upstream.ok) {
    const details = await readErrorDetails(upstream, env)
    return json(
      {
        ok: false,
        http_status: null,
        ...base,
        error_stage: 'http',
        error: `O Santander de produção recusou a consulta coletiva de boletos (HTTP ${httpStatus}).`,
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
        error: 'Resposta da consulta coletiva do Santander de produção não é JSON válido.',
      },
      502,
    )
  }

  // Paginação e dados do Santander preservados (devolvidos íntegros em
  // "result"): o backend Skip é quem sanitiza antes de entregar ao frontend.
  return json(
    {
      ok: true,
      environment: 'production',
      error_stage: null,
      http_status: httpStatus,
      elapsed_ms: elapsedMs,
      workspace_id: WORKSPACE_ID,
      query: {
        status: params.status,
        dueDateInitial: params.dueDateInitial || null,
        dueDateFinal: params.dueDateFinal || null,
        paymentDateInitial: params.paymentDateInitial || null,
        paymentDateFinal: params.paymentDateFinal || null,
        bankNumber: params.bankNumber,
        clientNumber: params.clientNumber,
        _limit: params.limit,
        _offset: params.offset,
      },
      result: data,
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

/** v0.0.30 — Sanitização RECURSIVA de estruturas de erro do Santander: percorre
 * objetos/arrays em qualquer profundidade, sanitiza cada string (segredos,
 * tokens, tags HTML, caracteres de controle) e trunca. Documentos pessoais
 * (CPF/CNPJ) e campos sensíveis são removidos/mascarados. */
const SENSITIVE_KEY_PATTERN =
  /(token|secret|password|authorization|credential|apikey|api_key|client_id|signature|bearer|access_token)/i
const SENSITIVE_VALUE_PATTERN =
  /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b|\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g

function sanitizeStructure(value, env, depth = 0) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const cleaned = (sanitize(value, env) || '').replace(SENSITIVE_VALUE_PATTERN, '[doc]')
    return cleaned === '' ? null : cleaned
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (depth > 8) return '[truncado]'
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeStructure(item, env, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[redigido]'
      } else {
        out[key] = sanitizeStructure(item, env, depth + 1)
      }
    }
    return out
  }
  return null
}

/** Coleta TODAS as mensagens de erro de validação do corpo do Santander, em
 * qualquer aninhamento: chaves message/detail/description/error_message/
 * field/field_name/property/reason — não só a primeira. */
function collectValidationMessages(value, out, depth = 0) {
  if (out.length >= 20 || value === null || typeof value !== 'object' || depth > 8) return
  if (Array.isArray(value)) {
    for (const item of value) collectValidationMessages(item, out, depth + 1)
    return
  }
  for (const [key, item] of Object.entries(value)) {
    if (out.length >= 20) return
    if (
      /^(message|detail|description|error_message|errormessage|field|field_name|fieldname|property|reason)$/i.test(
        key,
      ) &&
      typeof item === 'string' &&
      item.trim() !== ''
    ) {
      out.push(item.trim())
      continue
    }
    collectValidationMessages(item, out, depth + 1)
  }
}

/** Lê o corpo de um erro HTTP do Santander e extrai só campos de diagnóstico:
 * código OAuth (error), descrição OAuth (error_description) e uma mensagem curta.
 * O corpo bruto nunca é devolvido.
 * v0.0.30 — além disso, devolve "validation_details": a ESTRUTURA COMPLETA de
 * erros que o Santander devolver (erros aninhados, "details", códigos, campos),
 * com TODAS as mensagens — não só a primeira — após sanitização recursiva
 * (sanitizeStructure: segredos, tokens, documentos pessoais e campos sensíveis
 * removidos/mascarados), e "validation_messages": a lista plana de mensagens.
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
    const messages = []
    collectValidationMessages(parsed, messages)
    return {
      oauth_error: sanitize(parsed.error, env),
      oauth_error_description: sanitize(parsed.error_description, env),
      upstream_message: sanitize(
        firstString(
          parsed.error_description,
          parsed.message,
          parsed.detail,
          messages[0],
          parsed._message,
        ),
        env,
      ),
      validation_messages: messages.length > 0 ? messages.map((m) => sanitize(m, env)) : null,
      validation_details: sanitizeStructure(parsed, env),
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
