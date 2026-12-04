// pocketbase/hooks/santander_bill_pdf.pb.js
// ETAPA 06 (v0.0.20) — Segunda via OFICIAL em PDF (arquivo real, não link).
// v0.0.21 — o diagnóstico sanitizado do download (hostname bloqueado pela
// allowlist, estágio initial|redirect, redirects) é repassado ao painel TAMBÉM
// em respostas 502 (download do PDF fora da allowlist).
// Operação oficial (OpenAPI 3.0.3): POST /bills/{bill_id}/bank_slips, com o
// bill_id (parâmetro BillIdPDF do YAML) = "<BankNumber>.<BeneficiaryCode>" —
// ordem INVERTIDA em relação à consulta detalhada (BeneficiaryCode.BankNumber).
// Corpo: { payerDocumentNumber: <integer/int64, maxLength 15> }.
//
// Fluxo: painel → backend Skip (esta rota) → Worker mTLS → Santander → link
// oficial do PDF (validade de 5 MINUTOS, com parâmetros de autorização na
// própria URL) → o WORKER baixa o PDF imediatamente (allowlist de hosts,
// sem credenciais) e devolve o binário em base64 → este hook valida
// tamanho/Content-Type/assinatura %PDF- e repassa o arquivo ao painel.
// O link temporário do Santander NUNCA é exposto ao navegador e o PDF nunca
// é reconstruído/artificial aqui.
//
// Normalização de CPF/CNPJ: o Santander devolveu CNPJ com 15 dígitos (zero
// adicional à esquerda, ex.: 004272598000129). Normalizamos para exibição e
// cruzamento futuro (CPF 11 / CNPJ 14, DV validado), PRESERVANDO o documento
// original (formato que a API espera no corpo do PDF) para operações bancárias.
//
// IMPORTANTE (JSVM do PocketBase): funções/variáveis de topo NÃO são visíveis
// dentro dos callbacks — toda a lógica vive inline no callback.

/**
 * POST /backend/v1/santander/bill-pdf
 * Body: {
 *   bank_number: string,            // Nosso Número (1 a 13 dígitos)
 *   beneficiary_code?: string,      // convênio (default: config do ambiente)
 *   payer_document_number?: string, // documento do pagador (default: da consulta)
 *   environment?: 'sandbox' | 'production'
 * }
 */
routerAdd('POST', '/backend/v1/santander/bill-pdf', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  // --- helpers inline (JSVM: nada de topo) ---
  function sanitizeText(value) {
    if (value === null || value === undefined) return null
    let out = String(value)
      .replace(/<[^>]*>/g, ' ')
      .replace(/Bearer\s+[\w.~+/-]+=*/gi, 'Bearer [redigido]')
      .replace(
        /(access_token|client_secret|token)["']?\s*[:=]\s*["']?[^"'\s,&}]+/gi,
        '$1=[redigido]',
      )
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return out.length > 300 ? out.slice(0, 300) + '…' : out
  }

  function sanitizeNumber(value) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  /**
   * Normalização de CPF/CNPJ (ETAPA 06):
   * - remove máscara e zeros à esquerda excedentes;
   * - CPF: exatamente 11 dígitos, DV validado (módulo 11);
   * - CNPJ: exatamente 14 dígitos após remover o zero residual do 15º
   *   (004272598000129 → 04272598000129), DV validado (módulo 11);
   * - devolve { kind, normalized, original, valid, reason }.
   */
  function normalizeDocument(raw) {
    var value = String(raw === null || raw === undefined ? '' : raw).replace(/\D/g, '')
    if (!value)
      return { kind: null, normalized: null, original: null, valid: false, reason: 'empty' }
    var original = value
    // Remove UM zero à esquerda excedente do CNPJ devolvido com 15 posições.
    if (value.length === 15 && value.charAt(0) === '0') value = value.slice(1)

    function digit(body, weights) {
      var sum = 0
      for (var i = 0; i < body.length; i++) sum += Number(body.charAt(i)) * weights[i]
      var r = sum % 11
      var d = 11 - r
      return r < 2 ? 0 : d
    }

    if (value.length === 11) {
      var bodyCpf = value.slice(0, 9)
      var d1 = digit(bodyCpf, [10, 9, 8, 7, 6, 5, 4, 3, 2])
      var d2 = digit(bodyCpf + String(d1), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
      var ok = value === bodyCpf + String(d1) + String(d2)
      return {
        kind: 'CPF',
        normalized: ok ? value : value,
        original: original,
        valid: ok,
        reason: ok ? null : 'cpf_check_digits',
      }
    }
    if (value.length === 14) {
      var bodyCnpj = value.slice(0, 12)
      var w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
      var w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
      var c1 = digit(bodyCnpj, w1)
      var c2 = digit(bodyCnpj + String(c1), w2)
      var ok2 = value === bodyCnpj + String(c1) + String(c2)
      return {
        kind: 'CNPJ',
        normalized: value,
        original: original,
        valid: ok2,
        reason: ok2 ? null : 'cnpj_check_digits',
      }
    }
    return { kind: null, normalized: value, original: original, valid: false, reason: 'length' }
  }

  function normalizeBankNumber(raw) {
    var value = String(raw === null || raw === undefined ? '' : raw).trim()
    value = value.split('-')[0]
    value = value.replace(/\s+/g, '')
    if (!/^\d{1,13}$/.test(value)) return null
    return value
  }

  function writeLog(logCtx) {
    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'bill_pdf')
      log.set('environment', logCtx.environment)
      log.set('status', logCtx.status)
      log.set('http_status', logCtx.httpStatus)
      log.set('duration_ms', logCtx.duration)
      log.set('summary', logCtx.summary)
      log.set('user_email', logCtx.authEmail)
      if (logCtx.errorMessage) log.set('error_message', logCtx.errorMessage)
      log.set('details', JSON.stringify(logCtx.details))
      e.app.save(log)
    } catch (_) {}
  }

  const startTime = Date.now()
  const data = e.requestInfo().body || {}

  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const envLabel = environment === 'production' ? 'Produção' : 'Sandbox'

  const rawBankNumber = String(data.bank_number || data.bankNumber || '').trim()
  let beneficiaryCode = String(data.beneficiary_code || data.beneficiaryCode || '').trim()
  let payerDocument = String(data.payer_document_number || data.payerDocumentNumber || '').trim()

  if (!rawBankNumber) {
    throw new BadRequestError('Informe o Nosso Número (bankNumber) do boleto para o PDF.')
  }

  const bankNumber = normalizeBankNumber(rawBankNumber)
  if (!bankNumber) {
    throw new BadRequestError(
      'Nosso Número inválido: use somente dígitos, de 1 a 13 posições (ex.: 0000000024350).',
    )
  }

  // Convênio: do pedido ou da config do ambiente (mesmo padrão da consulta).
  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {}
  if (!beneficiaryCode && config) {
    beneficiaryCode = (config.getString('beneficiary_code') || '').trim()
  }
  const gatewayUrl = config ? (config.getString('gateway_url') || '').trim() : ''

  if (!beneficiaryCode) {
    throw new BadRequestError('Código do convênio (beneficiaryCode) não informado.')
  }
  if (!/^\d{1,9}$/.test(beneficiaryCode)) {
    throw new BadRequestError('Código do convênio inválido: use somente dígitos (até 9 posições).')
  }
  if (!gatewayUrl) {
    throw new BadRequestError(
      'URL do gateway (Worker Cloudflare) não configurada no painel Santander (' + envLabel + ').',
    )
  }

  // Documento do pagador: do pedido ou da última consulta detalhada persistida.
  // Preserva o ORIGINAL (formato que a API espera no corpo do PDF — integer).
  let docNormalized = null
  if (payerDocument) {
    docNormalized = normalizeDocument(payerDocument)
    if (!docNormalized.valid) {
      throw new BadRequestError(
        'Documento do pagador inválido: ' +
          (docNormalized.reason === 'cpf_check_digits'
            ? 'CPF com dígito verificador incorreto.'
            : docNormalized.reason === 'cnpj_check_digits'
              ? 'CNPJ com dígito verificador incorreto.'
              : 'use CPF com 11 dígitos ou CNPJ com 14 dígitos.'),
      )
    }
  } else {
    // Consulta detalhada persistiu o pagador? Tenta recuperar (mesmo ambiente).
    try {
      const det = e.app.findFirstRecordByFilter(
        'santander_bill_queries',
        "environment = '" + environment + "' && bank_number = '" + bankNumber + "'",
        '-created',
      )
      var storedPayer = det.getString('payer_document_number') || ''
      if (storedPayer) {
        payerDocument = storedPayer
        docNormalized = normalizeDocument(storedPayer)
      }
    } catch (_) {}
  }

  const gatewayToken = $os.getenv('SANTANDER_GATEWAY_TOKEN') || ''
  if (!gatewayToken) {
    throw new BadRequestError(
      'Token do gateway não configurado (secret SANTANDER_GATEWAY_TOKEN). Configure no cofre Skip.',
    )
  }

  const gatewayBase = gatewayUrl
    .replace(/\/+$/, '')
    .replace(/\/(production\/)?(auth\/token|bills|bill-detail|bill-pdf)$/i, '')
  const gatewayEndpoint = gatewayBase + '/production/bill-pdf'

  let gwRes = null
  let callError = null
  try {
    gwRes = $http.send({
      url: gatewayEndpoint,
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + gatewayToken,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        bankNumber: bankNumber,
        beneficiaryCode: beneficiaryCode,
        payerDocumentNumber: payerDocument || null,
      }),
      timeout: 30,
    })
  } catch (err) {
    callError = err
  }

  const duration = Date.now() - startTime

  if (callError || !gwRes) {
    const errorMsg = callError ? String(callError) : 'Nenhuma resposta do gateway (Worker).'
    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: 502,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary:
        'Falha de comunicação com o gateway (Worker) na solicitação do PDF (' + envLabel + ')',
      errorMessage: sanitizeText(errorMsg),
      details: {
        bank_number_sent: bankNumber,
        beneficiary_code: beneficiaryCode,
        gateway_error_stage: 'transport',
      },
    })
    return e.json(502, {
      success: false,
      error_code: 'GATEWAY_ERROR',
      message: 'Falha ao comunicar com o gateway do PDF (Worker Cloudflare).',
      technical_details: sanitizeText(errorMsg),
      environment: environment,
      duration_ms: duration,
    })
  }

  const gwStatus = gwRes.statusCode
  let gwBody = null
  try {
    gwBody = JSON.parse(String(gwRes.raw || ''))
  } catch (_) {
    gwBody = null
  }

  if (!gwBody || gwBody.ok !== true || gwStatus < 200 || gwStatus >= 300) {
    const errorStage = sanitizeText(gwBody && gwBody.error_stage) || 'unknown'
    const stageMessages = {
      token: 'O gateway não obteve Access Token do Santander.',
      transport: 'Falha de transporte TLS entre o gateway e o Santander.',
      redirect: 'O gateway bloqueou um redirecionamento do Santander.',
      http: 'O Santander recusou a solicitação do PDF (erro HTTP).',
      response: 'Resposta inválida do Santander ao gateway (PDF).',
      security: 'O link do PDF falhou na validação de segurança e não será repassado.',
      download: 'O gateway não conseguiu baixar o PDF do armazenamento oficial.',
      config: 'Configuração incompleta no gateway (Worker).',
    }
    const friendly =
      (gwBody && sanitizeText(gwBody.error)) ||
      stageMessages[errorStage] ||
      'Falha na solicitação do PDF via gateway.'

    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: gwStatus >= 400 ? 'Gateway HTTP ' + gwStatus : null,
      details: {
        bank_number_sent: bankNumber,
        beneficiary_code: beneficiaryCode,
        payer_doc_provided: Boolean(payerDocument),
        gateway_error_stage: errorStage,
        gateway_http_status: gwStatus,
      },
    })
    // v0.0.21 — repassa ao painel o diagnóstico sanitizado do Worker também em
    // 502: além de error/http_status, o objeto "download" traz o HOSTNAME exato
    // bloqueado pela allowlist (blocked_host), o estágio (initial|redirect) e a
    // contagem de redirecionamentos — nunca a URL completa nem valores de SAS.
    const gatewayDownloadDiag = sanitizeDiag(gwBody && gwBody.download)
    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: gwStatus >= 400 ? 'Gateway HTTP ' + gwStatus : null,
      details: {
        bank_number_sent: bankNumber,
        beneficiary_code: beneficiaryCode,
        payer_doc_provided: Boolean(payerDocument),
        gateway_error_stage: errorStage,
        gateway_http_status: gwStatus,
        download: gatewayDownloadDiag,
      },
    })
    return e.json(502, {
      success: false,
      error_code: 'GATEWAY_ERROR',
      message: friendly,
      environment: environment,
      gateway: {
        error_stage: errorStage,
        http_status: sanitizeNumber(gwBody && gwBody.http_status),
        upstream_message: sanitizeText(gwBody && gwBody.upstream_message),
        trace_id: sanitizeText(gwBody && gwBody.trace_id),
        elapsed_ms: sanitizeNumber(gwBody && gwBody.elapsed_ms),
      },
      download: gatewayDownloadDiag,
      duration_ms: duration,
    })
  }

  // --- Sucesso: PDF REAL baixado pelo Worker (binário em base64) ---
  const b64 = String(gwBody.content_base64 || '')
  const sizeBytes = sanitizeNumber(gwBody.size_bytes)
  const contentType = sanitizeText(gwBody.content_type) || null
  const linkHost = sanitizeText(gwBody.link_host) || null
  const genAt = sanitizeText(gwBody.generated_at) || null
  const dlDiag = gwBody.download && typeof gwBody.download === 'object' ? gwBody.download : null

  // Tamanho: > 0 e dentro do teto do Worker (5 MB). A validação de
  // Content-Type e assinatura %PDF- (e a rejeição de XML/HTML de erro do
  // armazenamento) já foi feita pelo Worker — aqui apenas conferimos o mínimo
  // para não repassar corpo vazio/absurdo.
  const PDF_MAX_BYTES = 5 * 1024 * 1024
  if (!b64 || !sizeBytes || sizeBytes <= 0 || sizeBytes > PDF_MAX_BYTES) {
    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: 'Resposta do gateway sem o binário do PDF (tamanho inválido ou ausente).',
      errorMessage: null,
      details: {
        bank_number_sent: bankNumber,
        beneficiary_code: beneficiaryCode,
        gateway_error_stage: 'response',
        pdf_size_bytes: sizeBytes,
      },
    })
    return e.json(502, {
      success: false,
      error_code: 'PDF_CONTENT_INVALID',
      message: 'O gateway não devolveu o arquivo do PDF (conteúdo ausente ou tamanho inválido).',
      environment: environment,
      duration_ms: duration,
    })
  }

  // Assinatura %PDF- conferida no primeiro bloco decodificável (10 bytes).
  var head = ''
  try {
    head = atob(b64.slice(0, 16)).slice(0, 10)
  } catch (_) {
    head = ''
  }
  var signatureOk = head.indexOf('%PDF-') === 0
  // v0.0.23 — o Worker normaliza o tipo para application/pdf (origem pode ser
  // application/octet-stream). Qualquer outro tipo é rejeitado.
  var contentTypeOk =
    contentType === 'application/pdf' || contentType === 'application/octet-stream'

  function sanitizeDiag(raw) {
    if (!raw || typeof raw !== 'object') return null
    return {
      // v0.0.21 — diagnóstico do bloqueio pela allowlist: apenas o HOSTNAME
      // (nunca URL completa nem valores de parâmetros SAS), estágio do bloqueio
      // (initial|redirect) e contagem de redirecionamentos precedentes.
      blocked_host: sanitizeText(raw.blocked_host),
      blocked_stage: sanitizeText(raw.blocked_stage),
      redirect_count: sanitizeNumber(raw.redirect_count),
      link_http_status: sanitizeNumber(raw.link_http_status),
      link_content_type: sanitizeText(raw.link_content_type),
      link_has_query: Boolean(raw.link_has_query),
      link_has_authorization_params: Boolean(raw.link_has_authorization_params),
      link_query_param_names: Array.isArray(raw.link_query_param_names)
        ? raw.link_query_param_names.slice(0, 12).map(function (n) {
            return String(n)
          })
        : [],
      download_http_status: sanitizeNumber(raw.download_http_status),
      download_content_type: sanitizeText(raw.download_content_type),
      download_bytes: sanitizeNumber(raw.download_bytes),
      download_final_host: sanitizeText(raw.download_final_host),
      download_followed_redirect: Boolean(raw.download_followed_redirect),
      storage_error_code: sanitizeText(raw.storage_error_code),
      // v0.0.23 — validação de conteúdo: assinatura %PDF-, Content-Type de origem
      // aceito e o tipo normalizado (application/pdf). Nunca URL nem SAS.
      pdf_signature_ok: typeof raw.pdf_signature_ok === 'boolean' ? raw.pdf_signature_ok : null,
      content_type_ok: typeof raw.content_type_ok === 'boolean' ? raw.content_type_ok : null,
      original_content_type: sanitizeText(raw.original_content_type),
      normalized_content_type: sanitizeText(raw.normalized_content_type),
      elapsed_ms: sanitizeNumber(raw.elapsed_ms),
    }
  }
  const diag = sanitizeDiag(dlDiag)

  if (!signatureOk || !contentTypeOk) {
    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: 'Binário do PDF falhou na validação da assinatura %PDF-.',
      errorMessage: null,
      details: {
        bank_number_sent: bankNumber,
        beneficiary_code: beneficiaryCode,
        gateway_error_stage: 'signature',
        pdf_size_bytes: sizeBytes,
        pdf_content_type: contentType,
        download: diag,
      },
    })
    return e.json(502, {
      success: false,
      error_code: 'PDF_SIGNATURE_INVALID',
      message: !contentTypeOk
        ? 'O arquivo recebido do gateway não tem Content-Type de PDF aceito — nenhum XML/HTML/JSON é aceito como boleto.'
        : 'O arquivo recebido do gateway não é um PDF válido (assinatura %PDF- ausente) — nenhum erro XML/HTML é aceito como boleto.',
      environment: environment,
      download: diag,
      duration_ms: duration,
    })
  }

  writeLog({
    environment: environment,
    status: 'success',
    httpStatus: gwStatus,
    duration: duration,
    authEmail: auth.email || 'admin',
    summary: 'PDF oficial do boleto baixado e entregue (' + sizeBytes + ' bytes) — ' + envLabel,
    errorMessage: null,
    details: {
      bank_number_sent: bankNumber,
      beneficiary_code: beneficiaryCode,
      link_host: linkHost,
      pdf_size_bytes: sizeBytes,
      pdf_content_type: contentType,
      payer_doc_provided: Boolean(payerDocument),
      payer_doc_kind: docNormalized ? docNormalized.kind : null,
      payer_doc_valid: docNormalized ? docNormalized.valid : null,
      download: diag,
    },
  })

  return e.json(200, {
    success: true,
    environment: environment,
    query: {
      bank_number_sent: bankNumber,
      beneficiary_code: beneficiaryCode,
      bill_id_pdf: bankNumber + '.' + beneficiaryCode, // BillIdPDF: BankNumber.BeneficiaryCode
      payer_document_original: payerDocument || null,
      payer_document_normalized: docNormalized ? docNormalized.normalized : null,
      payer_document_kind: docNormalized ? docNormalized.kind : null,
    },
    pdf: {
      content_base64: b64,
      size_bytes: sizeBytes,
      content_type: 'application/pdf',
      signature_ok: true,
      generated_at: genAt,
      link_host: linkHost,
      download: diag,
    },
    gateway: {
      http_status: gwStatus,
      elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
    },
    duration_ms: duration,
  })
})
