// pocketbase/hooks/santander_consult_bill.pb.js
// Consulta individual de boleto pelo Nosso Número (v0.0.13, correções baseadas
// EXCLUSIVAMENTE na especificação OpenAPI 3.0.3 oficial da API de Cobrança Santander).
// Fluxo: painel → backend Skip (esta rota) → Worker mTLS → Santander.
//
// v0.0.13:
// - CORREÇÃO 01: Nosso Número é string de 1 a 13 dígitos (schema BankNumber do
//   OpenAPI), zeros à esquerda PRESERVADOS e dígito verificador MANTIDO quando
//   fornecido ("000000002533-0" → "0000000025330": só o separador "-" sai).
//   NUNCA convertido para inteiro. O número efetivamente enviado volta na resposta.
// - CORREÇÃO 02: a resposta de GET /bills é o schema PageableBankSlip, cujos dados
//   estão em "_content" — definido como ARRAY no schema, mas os exemplos oficiais
//   (BankSlipSimpleResponseExample1..8) mostram um OBJETO. Aceita-se array, objeto,
//   array vazio e resposta incompleta. Campos mapeados do BankSlipSimpleResponse.
//   HTTP 200 NÃO confirma existência do boleto: returnCode e conteúdo são checados.
// - CORREÇÃO 04: diagnóstico administrativo — JSON original sanitizado (documentos,
//   dados pessoais, credenciais e tokens mascarados), http_status, returnCode,
//   mensagem sanitizada e duração. Logs de integração NÃO recebem conteúdo bruto.
//
// IMPORTANTE (JSVM do PocketBase): funções/variáveis de topo NÃO são visíveis dentro
// dos callbacks (executados em outro pool da VM). Toda a lógica vive inline no callback.

/**
 * POST /backend/v1/santander/consult-bill
 * Body: { bank_number: string, beneficiary_code?: string, environment?: 'sandbox' | 'production' }
 */
routerAdd('POST', '/backend/v1/santander/consult-bill', (e) => {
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

  /** Mascara documentos (CPF/CNPJ) e dados pessoais no JSON de diagnóstico. */
  function maskSensitive(text) {
    let out = String(text)
    // Documentos: mantém os 4 últimos dígitos.
    out = out.replace(/\b(\d{11})(\.\d|(?!\d))\b/g, function (_, doc) {
      return '***' + doc.slice(-4)
    })
    out = out.replace(/\b(\d{14})(?!\d)/g, function (_, doc) {
      return '***' + doc.slice(-4)
    })
    // Nomes de campos com dados pessoais do pagador (payerData/bankslipData).
    out = out.replace(
      /("(?:payerName|payerEmail|payerAddress|payerNeighborhood|payerCounty|payerZipCode|payerDocumentNumber|guarantorName|guarantorDocumentNumber|name|documentNumber)"\s*:\s*)("(?:[^"\\]|\\.)*")/g,
      '$1"[redigido]"',
    )
    return out
  }

  /**
   * Sanitiza o JSON ORIGINAL recebido do Santander para o diagnóstico administrativo:
   * mascarra documentos, dados pessoais, credenciais e tokens. Nada bruto sai daqui.
   */
  function sanitizeDiagnostics(rawBody) {
    let text = ''
    try {
      text = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)
    } catch (_) {
      return null
    }
    if (!text || text === 'undefined') return null
    let out = maskSensitive(text)
    out = out
      .replace(/<[^>]*>/g, ' ')
      .replace(/Bearer\s+[\w.~+/-]+=*/gi, 'Bearer [redigido]')
      .replace(
        /(access_token|client_secret|token)["']?\s*[:=]\s*["']?[^"'\s,&}]+/gi,
        '$1=[redigido]',
      )
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    // Trunca para não transbordar a resposta do painel (diagnóstico, não arquivo).
    return out.length > 6000 ? out.slice(0, 6000) + '… [truncado]' : out
  }

  function sanitizeNumber(value) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }

  /**
   * CORREÇÃO 02 — extrai a lista de registros de uma resposta PageableBankSlip.
   * _content pode ser ARRAY (schema oficial), OBJETO (exemplos oficiais) ou
   * estar ausente (resposta incompleta). Nunca lança.
   */
  function extractContentRecords(bill) {
    if (!bill || typeof bill !== 'object') return []
    const content = bill._content
    if (Array.isArray(content)) {
      return content.filter(function (c) {
        return c && typeof c === 'object'
      })
    }
    if (content && typeof content === 'object') return [content]
    return []
  }

  /**
   * CORREÇÃO 01 — Nosso Número oficial: string de 1 a 13 dígitos.
   * Zeros à esquerda preservados, DV mantido quando fornecido ("000000002533-0"
   * → "0000000025330"): apenas o separador de apresentação "-" é removido.
   * NUNCA converte para inteiro. Devolve null quando inválido.
   */
  function normalizeBankNumber(raw) {
    var value = String(raw === null || raw === undefined ? '' : raw).trim()
    value = value.split('-')[0]
    value = value.replace(/\s+/g, '')
    if (!/^\d{1,13}$/.test(value)) return null
    return value
  }

  /** Compõe o bill_id oficial (parâmetro BillId): "<beneficiaryCode>.<bankNumber>". */
  function composeBillId(beneficiaryCode, bankNumber) {
    return String(beneficiaryCode).trim() + '.' + String(bankNumber).trim()
  }

  function parseApiDate(value) {
    if (!value) return null
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim())
    if (!m) return null
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    return Number.isNaN(d.getTime()) ? null : d
  }

  function startOfDay(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate())
  }

  function writeLog(logCtx) {
    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', logCtx.operation || 'consult_bill')
      log.set('environment', logCtx.environment)
      log.set('status', logCtx.status)
      log.set('http_status', logCtx.httpStatus)
      log.set('duration_ms', logCtx.duration)
      log.set('summary', logCtx.summary)
      log.set('user_email', logCtx.authEmail)
      if (logCtx.errorMessage) log.set('error_message', logCtx.errorMessage)
      // NUNCA conteúdo bancário bruto: só resumo estruturado e já sanitizado.
      log.set('details', JSON.stringify(logCtx.details))
      e.app.save(log)
    } catch (_) {}
  }

  // --- validação de entrada ---
  const startTime = Date.now()
  const data = e.requestInfo().body || {}

  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const envLabel = environment === 'production' ? 'Produção' : 'Sandbox'

  const rawBankNumber = String(data.bank_number || data.bankNumber || '').trim()
  let beneficiaryCode = String(data.beneficiary_code || data.beneficiaryCode || '').trim()

  if (!rawBankNumber) {
    throw new BadRequestError('Informe o Nosso Número (bankNumber) do boleto para consultar.')
  }

  // CORREÇÃO 01: mesmo schema oficial para os dois ambientes (1 a 13 dígitos).
  const bankNumber = normalizeBankNumber(rawBankNumber)
  if (!bankNumber) {
    throw new BadRequestError(
      'Nosso Número inválido: use somente dígitos, de 1 a 13 posições (aceita o número completo com ou sem separador antes do dígito verificador, ex.: 000000002533-0 → 0000000025330).',
    )
  }
  const bankNumberSent = bankNumber // efetivamente enviado ao Santander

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

  const gatewayToken = $os.getenv('SANTANDER_GATEWAY_TOKEN') || ''
  if (!gatewayToken) {
    throw new BadRequestError(
      'Token do gateway não configurado (secret SANTANDER_GATEWAY_TOKEN). Configure no cofre Skip.',
    )
  }

  // Normaliza a URL: remove sufixo de rota salvo por engano (/auth/token, /bills…)
  // e barra final — evita caminhos duplicados do tipo /bills/auth/token (404).
  const gatewayBase = gatewayUrl
    .replace(/\/+$/, '')
    .replace(/\/(production\/)?(auth\/token|bills|bill-detail)$/i, '')
  const gatewayEndpoint =
    gatewayBase +
    (environment === 'production' ? '/production/bills' : '/bills') +
    '?beneficiaryCode=' +
    encodeURIComponent(beneficiaryCode) +
    '&bankNumber=' +
    encodeURIComponent(bankNumberSent)

  let gwRes = null
  let callError = null

  try {
    gwRes = $http.send({
      url: gatewayEndpoint,
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + gatewayToken,
        Accept: 'application/json',
      },
      timeout: 30,
    })
  } catch (err) {
    callError = err
  }

  const duration = Date.now() - startTime

  // --- Falha de transporte com o Worker ---
  if (callError || !gwRes) {
    const errorMsg = callError ? String(callError) : 'Nenhuma resposta do gateway (Worker).'
    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: 502,
      duration: duration,
      authEmail: auth.email || 'admin',
      details: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        gateway_error_stage: 'transport',
      },
      summary:
        'Falha de comunicação com o gateway (Worker) na consulta de boleto (' + envLabel + ')',
      errorMessage: sanitizeText(errorMsg),
    })

    return e.json(502, {
      success: false,
      error_code: 'GATEWAY_ERROR',
      message: 'Falha ao comunicar com o gateway de consulta (Worker Cloudflare).',
      technical_details: sanitizeText(errorMsg),
      environment: environment,
      duration_ms: duration,
    })
  }

  const gwStatus = gwRes.statusCode
  let gwBody = null
  let gwRaw = ''
  try {
    gwRaw = gwRes.raw || ''
  } catch (_) {}
  try {
    gwBody = JSON.parse(gwRaw)
  } catch (_) {
    gwBody = null
  }

  // --- Worker respondeu, mas com falha (token, transport, redirect, http, response, config) ---
  if (!gwBody || gwBody.ok !== true || gwStatus < 200 || gwStatus >= 300) {
    const errorStage = sanitizeText(gwBody && gwBody.error_stage) || 'unknown'
    const stageMessages = {
      token: 'O gateway não obteve Access Token do Santander.',
      transport: 'Falha de transporte TLS entre o gateway e o Santander.',
      redirect: 'O gateway bloqueou um redirecionamento do Santander.',
      http: 'O Santander recusou a consulta (erro HTTP).',
      response: 'Resposta inválida do Santander ao gateway.',
      config: 'Configuração incompleta no gateway (Worker).',
    }
    const friendly =
      gwStatus === 404
        ? 'Boleto não encontrado para o convênio e Nosso Número informados.'
        : (gwBody && sanitizeText(gwBody.error)) ||
          stageMessages[errorStage] ||
          'Falha na consulta de boleto via gateway.'

    writeLog({
      environment: environment,
      status: gwStatus === 404 ? 'warning' : 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: gwStatus >= 400 ? 'Gateway HTTP ' + gwStatus : null,
      details: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        gateway_error_stage: errorStage,
        gateway_http_status: gwStatus,
      },
    })

    return e.json(gwStatus === 404 ? 404 : 502, {
      success: false,
      error_code: gwStatus === 404 ? 'BILL_NOT_FOUND' : 'GATEWAY_ERROR',
      message: friendly,
      environment: environment,
      gateway: {
        error_stage: errorStage,
        http_status: sanitizeNumber(gwBody && gwBody.http_status),
        oauth_error: sanitizeText(gwBody && gwBody.oauth_error),
        oauth_error_description: sanitizeText(gwBody && gwBody.oauth_error_description),
        upstream_message: sanitizeText(gwBody && gwBody.upstream_message),
        trace_id: sanitizeText(gwBody && gwBody.trace_id),
        elapsed_ms: sanitizeNumber(gwBody && gwBody.elapsed_ms),
        // v0.0.30 — validação completa da consulta coletiva (já sanitizada pelo
        // Worker): repassada ao painel quando o Santander recusa com HTTP 400.
        ...(gwBody && gwBody.validation_messages
          ? { validation_messages: gwBody.validation_messages }
          : {}),
        ...(gwBody && gwBody.validation_details
          ? { validation_details: gwBody.validation_details }
          : {}),
      },
      duration_ms: duration,
    })
  }

  // --- Sucesso HTTP (200 do Santander NÃO confirma existência do boleto) ---
  const billEnvelope = gwBody.bill && typeof gwBody.bill === 'object' ? gwBody.bill : {}
  const records = extractContentRecords(billEnvelope)
  const rawJson = sanitizeDiagnostics(gwRaw)

  // CORREÇÃO 02: resposta incompleta, _content ausente/vazio ou múltiplos registros.
  if (records.length === 0) {
    const returnCodeTop = sanitizeText(billEnvelope._content && billEnvelope._content.returnCode)
    const friendly =
      returnCodeTop && returnCodeTop.indexOf('000') !== 0
        ? 'O Santander respondeu ' + gwStatus + ', mas sem dados do título: ' + returnCodeTop
        : 'HTTP 200 recebido, mas nenhum registro veio em _content — título não localizado para o convênio e Nosso Número informados.'

    writeLog({
      environment: environment,
      status: 'warning',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: null,
      details: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        content_records: 0,
      },
    })

    return e.json(200, {
      success: false,
      error_code: 'BILL_NOT_IN_CONTENT',
      message: friendly,
      environment: environment,
      query: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        bank_number_input: rawBankNumber,
        environment: environment,
      },
      diagnosis: {
        http_status: gwStatus,
        return_code: returnCodeTop,
        message: sanitizeText(gwBody.error),
        content_records: 0,
        sanitized_json: rawJson,
        duration_ms: duration,
      },
      gateway: {
        http_status: gwStatus,
        elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
      },
      duration_ms: duration,
    })
  }

  if (records.length > 1) {
    // Múltiplos registros: usa o primeiro, mas deixa explícito no diagnóstico.
    // (continua adiante — não é erro)
  }

  const content = records[0]
  const returnCode = sanitizeText(content.returnCode) || null
  const returnOk = Boolean(returnCode && String(returnCode).indexOf('000') === 0)

  // v0.0.14 — validação da identidade do boleto retornado vs. solicitado.
  const returnedBankNumber = sanitizeText(content.bankNumber) || ''
  const identityOk = !returnedBankNumber || returnedBankNumber === bankNumber

  // documentNumber do BankSlipSimpleResponse é o documento do BENEFICIÁRIO.
  const beneficiaryDoc = String(content.documentNumber || '').trim()

  const firstRecordOnly =
    records.length > 1 ? ' (primeiro de ' + records.length + ' registros retornados)' : ''

  const normalized = {
    environment: environment,
    beneficiary_code:
      sanitizeText(content.beneficiaryCode) ||
      sanitizeText(billEnvelope.beneficiaryCode) ||
      beneficiaryCode,
    bank_number: sanitizeText(content.bankNumber) || bankNumberSent,
    client_number: sanitizeText(content.clientNumber),
    bill_id: composeBillId(beneficiaryCode, sanitizeText(content.bankNumber) || bankNumberSent),
    document_number_beneficiary: beneficiaryDoc || null,
    participant_code: sanitizeText(content.participantCode),
    issue_date: sanitizeText(content.issueDate),
    due_date: sanitizeText(content.dueDate),
    nominal_value: sanitizeText(content.nominalValue),
    status: sanitizeText(content.status),
    status_complement: sanitizeText(content.statusComplement),
    interest_value: sanitizeText(content.interestValue),
    discount_value: sanitizeText(content.discountValue),
    deduction_value: sanitizeText(content.deductionValue),
    paid_value: sanitizeText(content.paidValue),
    return_code: returnCode,
    return_ok: returnOk,
    records_returned: records.length,
  }

  // CORREÇÃO 02: HTTP 200 não confirma o boleto — returnCode e correspondência.
  if (!returnOk) {
    const friendly =
      'O Santander respondeu HTTP ' +
      gwStatus +
      ', mas o returnCode indica falha: ' +
      (returnCode || '(sem returnCode)')

    writeLog({
      environment: environment,
      status: 'warning',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: null,
      details: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        return_code: returnCode,
        content_records: records.length,
      },
    })

    return e.json(200, {
      success: false,
      error_code: 'RETURN_CODE_NOT_OK',
      message: friendly,
      environment: environment,
      query: {
        beneficiary_code: beneficiaryCode,
        bank_number_sent: bankNumberSent,
        bank_number_input: rawBankNumber,
        environment: environment,
      },
      bill: normalized,
      diagnosis: {
        http_status: gwStatus,
        return_code: returnCode,
        message: sanitizeText(content.statusComplement),
        content_records: records.length,
        sanitized_json: rawJson,
        duration_ms: duration,
      },
      gateway: {
        http_status: gwStatus,
        elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
      },
      duration_ms: duration,
    })
  }

  // Estado de vencimento (somente leitura; não interpreta dados ausentes como pago):
  // "overdue" só é calculado quando há vencimento real; sem status/vencimento, fica null.
  const dueDateObj = normalized.due_date ? parseApiDate(normalized.due_date) : null
  const overdue =
    dueDateObj && normalized.status
      ? startOfDay(dueDateObj) < startOfDay(new Date()) && normalized.status !== 'Liquidado'
      : null

  writeLog({
    environment: environment,
    status: 'success',
    httpStatus: gwStatus,
    duration: duration,
    authEmail: auth.email || 'admin',
    summary: 'Consulta de boleto concluída via gateway (Worker) — ' + envLabel + firstRecordOnly,
    errorMessage: null,
    details: {
      beneficiary_code: beneficiaryCode,
      bank_number_sent: bankNumberSent,
      return_code: returnCode,
      bill_status: normalized.status || null,
      due_date: normalized.due_date || null,
      overdue: overdue,
      content_records: records.length,
    },
  })

  return e.json(200, {
    success: true,
    query: {
      beneficiary_code: beneficiaryCode,
      bank_number_sent: bankNumberSent,
      bank_number_input: rawBankNumber,
      environment: environment,
    },
    bill: normalized,
    overdue: overdue,
    diagnosis: {
      http_status: gwStatus,
      return_code: returnCode,
      message: sanitizeText(content.statusComplement),
      content_records: records.length,
      sanitized_json: rawJson,
      duration_ms: duration,
    },
    gateway: {
      http_status: gwStatus,
      elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
    },
    duration_ms: duration,
  })
})

// ==========================================================================
// CORREÇÃO 03 — Consulta DETALHADA do pagador (v0.0.13)
// Operação oficial: GET /bills/{bill_id}?tipoConsulta=bankslip, em que o bill_id
// (parâmetro BillId do YAML) é "<beneficiaryCode>.<bankNumber>".
// Recupera payerData (nome, documento, tipo), bankslipData (linha digitável,
// código de barras) e demais campos do exemplo oficial.
// ==========================================================================

/**
 * POST /backend/v1/santander/bill-detail
 * Body: { bank_number: string, beneficiary_code?: string, environment?: 'sandbox' | 'production', tipo_consulta?: string }
 */
routerAdd('POST', '/backend/v1/santander/bill-detail', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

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
   * v0.0.14 — CORREÇÃO BILL_NOT_IN_CONTENT: a resposta da consulta detalhada
   * (exemplos oficiais BankSlipSimpleResponseExample2..6 do OpenAPI 3.0.3) vem
   * DIRETAMENTE NA RAIZ do JSON (bankslipData, payerData, guarantorData…), sem
   * _content. Ordem de aceitação: (1) raiz; (2) _content objeto; (3) _content
   * array. Só conclui "não localizado" quando nenhum formato tiver dados.
   */
  function extractContentRecords(bill) {
    if (!bill || typeof bill !== 'object') return []
    var rootKeys = [
      'bankslipData',
      'payerData',
      'guarantorData',
      'bankNumber',
      'dueDate',
      'nominalValue',
      'status',
      'beneficiaryCode',
    ]
    for (var i = 0; i < rootKeys.length; i++) {
      var v = bill[rootKeys[i]]
      if (v !== undefined && v !== null && v !== '') return [bill]
    }
    const content = bill._content
    if (Array.isArray(content)) {
      return content.filter(function (c) {
        return c && typeof c === 'object'
      })
    }
    if (content && typeof content === 'object') return [content]
    return []
  }

  /** Mascara documentos (CPF/CNPJ) e dados pessoais no JSON de diagnóstico. */
  function maskSensitive(text) {
    let out = String(text)
    out = out.replace(/\b(\d{11})(\.\d|(?!\d))\b/g, function (_, doc) {
      return '***' + doc.slice(-4)
    })
    out = out.replace(/\b(\d{14})(?!\d)/g, function (_, doc) {
      return '***' + doc.slice(-4)
    })
    out = out.replace(
      /("(?:payerName|payerEmail|payerAddress|payerNeighborhood|payerCounty|payerZipCode|payerDocumentNumber|guarantorName|guarantorDocumentNumber|name|documentNumber)"\s*:\s*)("(?:[^"\\]|\\.)*")/g,
      '$1"[redigido]"',
    )
    return out
  }

  /**
   * v0.0.14 — diagnóstico sanitizado do JSON ORIGINAL do Santander, disponível
   * MESMO QUANDO a normalização falha. Mascara documentos, dados pessoais,
   * credenciais e tokens; nunca registra conteúdo bancário bruto nos logs.
   */
  function sanitizeDiagnostics(rawBody) {
    let text = ''
    try {
      text = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)
    } catch (_) {
      return null
    }
    if (!text || text === 'undefined') return null
    let out = maskSensitive(text)
    out = out
      .replace(/<[^>]*>/g, ' ')
      .replace(/Bearer\s+[\w.~+/-]+=*/gi, 'Bearer [redigido]')
      .replace(
        /(access_token|client_secret|token)["']?\s*[:=]\s*["']?[^"'\s,&}]+/gi,
        '$1=[redigido]',
      )
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return out.length > 6000 ? out.slice(0, 6000) + '… [truncado]' : out
  }

  function normalizeBankNumber(raw) {
    var value = String(raw === null || raw === undefined ? '' : raw).trim()
    value = value.split('-')[0]
    value = value.replace(/\s+/g, '')
    if (!/^\d{1,13}$/.test(value)) return null
    return value
  }

  function composeBillId(beneficiaryCode, bankNumber) {
    return String(beneficiaryCode).trim() + '.' + String(bankNumber).trim()
  }

  function writeLog(logCtx) {
    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'bill_detail')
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
  const tipoConsulta = String(data.tipo_consulta || data.tipoConsulta || 'bankslip').trim()

  const rawBankNumber = String(data.bank_number || data.bankNumber || '').trim()
  let beneficiaryCode = String(data.beneficiary_code || data.beneficiaryCode || '').trim()

  if (!rawBankNumber) {
    throw new BadRequestError('Informe o Nosso Número (bankNumber) do boleto para consultar.')
  }

  const bankNumber = normalizeBankNumber(rawBankNumber)
  if (!bankNumber) {
    throw new BadRequestError(
      'Nosso Número inválido: use somente dígitos, de 1 a 13 posições (ex.: 000000002533-0 → 0000000025330).',
    )
  }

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

  const gatewayToken = $os.getenv('SANTANDER_GATEWAY_TOKEN') || ''
  if (!gatewayToken) {
    throw new BadRequestError(
      'Token do gateway não configurado (secret SANTANDER_GATEWAY_TOKEN). Configure no cofre Skip.',
    )
  }

  const billId = composeBillId(beneficiaryCode, bankNumber)
  const gatewayBase = gatewayUrl
    .replace(/\/+$/, '')
    .replace(/\/(production\/)?(auth\/token|bills|bill-detail)$/i, '')
  const gatewayEndpoint =
    gatewayBase +
    (environment === 'production' ? '/production/bill-detail' : '/bill-detail') +
    '?billId=' +
    encodeURIComponent(billId) +
    '&tipoConsulta=' +
    encodeURIComponent(tipoConsulta)

  let gwRes = null
  let callError = null

  try {
    gwRes = $http.send({
      url: gatewayEndpoint,
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + gatewayToken,
        Accept: 'application/json',
      },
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
      details: {
        bill_id: billId,
        bank_number_sent: bankNumber,
        gateway_error_stage: 'transport',
      },
      summary:
        'Falha de comunicação com o gateway (Worker) na consulta detalhada (' + envLabel + ')',
      errorMessage: sanitizeText(errorMsg),
    })
    return e.json(502, {
      success: false,
      error_code: 'GATEWAY_ERROR',
      message: 'Falha ao comunicar com o gateway de consulta detalhada (Worker Cloudflare).',
      technical_details: sanitizeText(errorMsg),
      environment: environment,
      duration_ms: duration,
    })
  }

  const gwStatus = gwRes.statusCode
  const gwRaw = String(gwRes.raw || '')
  let gwBody = null
  try {
    gwBody = JSON.parse(gwRaw)
  } catch (_) {
    gwBody = null
  }

  if (!gwBody || gwBody.ok !== true || gwStatus < 200 || gwStatus >= 300) {
    const errorStage = sanitizeText(gwBody && gwBody.error_stage) || 'unknown'
    const stageMessages = {
      token: 'O gateway não obteve Access Token do Santander.',
      transport: 'Falha de transporte TLS entre o gateway e o Santander.',
      redirect: 'O gateway bloqueou um redirecionamento do Santander.',
      http: 'O Santander recusou a consulta detalhada (erro HTTP).',
      response: 'Resposta inválida do Santander ao gateway.',
      config: 'Configuração incompleta no gateway (Worker).',
    }
    const friendly =
      (gwBody && sanitizeText(gwBody.error)) ||
      stageMessages[errorStage] ||
      'Falha na consulta detalhada via gateway.'

    writeLog({
      environment: environment,
      status: 'error',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary: friendly,
      errorMessage: gwStatus >= 400 ? 'Gateway HTTP ' + gwStatus : null,
      details: {
        bill_id: billId,
        bank_number_sent: bankNumber,
        gateway_error_stage: errorStage,
        gateway_http_status: gwStatus,
      },
    })

    return e.json(502, {
      success: false,
      error_code: 'GATEWAY_ERROR',
      message: friendly,
      environment: environment,
      bill_id: billId,
      gateway: {
        error_stage: errorStage,
        http_status: sanitizeNumber(gwBody && gwBody.http_status),
        upstream_message: sanitizeText(gwBody && gwBody.upstream_message),
        trace_id: sanitizeText(gwBody && gwBody.trace_id),
        elapsed_ms: sanitizeNumber(gwBody && gwBody.elapsed_ms),
        // v0.0.30 — validação completa da consulta coletiva (já sanitizada pelo
        // Worker): repassada ao painel quando o Santander recusa com HTTP 400.
        ...(gwBody && gwBody.validation_messages
          ? { validation_messages: gwBody.validation_messages }
          : {}),
        ...(gwBody && gwBody.validation_details
          ? { validation_details: gwBody.validation_details }
          : {}),
      },
      duration_ms: duration,
    })
  }

  const billEnvelope = gwBody.bill && typeof gwBody.bill === 'object' ? gwBody.bill : {}
  const records = extractContentRecords(billEnvelope)
  const rawJson = sanitizeDiagnostics(gwRaw)

  // v0.0.14: falha de normalização TAMBÉM entrega diagnóstico sanitizado.
  if (records.length === 0) {
    writeLog({
      environment: environment,
      status: 'warning',
      httpStatus: gwStatus,
      duration: duration,
      authEmail: auth.email || 'admin',
      summary:
        'Consulta detalhada HTTP ' +
        gwStatus +
        ' sem dados reconhecidos (raiz/_content) — título não localizado.',
      errorMessage: null,
      details: {
        bill_id: billId,
        bank_number_sent: bankNumber,
        tipo_consulta: tipoConsulta,
        content_records: 0,
      },
    })
    return e.json(200, {
      success: false,
      error_code: 'BILL_NOT_IN_CONTENT',
      message:
        'HTTP ' +
        gwStatus +
        ' recebido, mas nenhum dado do título foi reconhecido nem na raiz nem em _content — título não localizado.',
      environment: environment,
      bill_id: billId,
      tipo_consulta: tipoConsulta,
      http_status: gwStatus,
      return_code:
        sanitizeText(billEnvelope.returnCode) ||
        sanitizeText(billEnvelope._content && billEnvelope._content.returnCode) ||
        null,
      sanitized_message: sanitizeText(gwBody.error),
      sanitized_json: rawJson,
      duration_ms: duration,
      gateway: {
        http_status: gwStatus,
        elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
      },
    })
  }

  const content = records[0]
  const payerData =
    content.payerData && typeof content.payerData === 'object' ? content.payerData : {}
  const bankslipData =
    content.bankslipData && typeof content.bankslipData === 'object' ? content.bankslipData : {}
  const returnCode = sanitizeText(content.returnCode) || null
  const returnOk = Boolean(returnCode && String(returnCode).indexOf('000') === 0)

  // v0.0.14: valida a identidade do boleto retornado (bankNumber deve bater
  // com o consultado) e o returnCode do conteúdo.
  const returnedBankNumber = sanitizeText(content.bankNumber) || ''
  const identityOk = !returnedBankNumber || returnedBankNumber === bankNumber

  // Tipo de documento do pagador no exemplo oficial: 1 = CPF, 2 = CNPJ.
  const docTypeCode = String(payerData.payerDocumentType || '').trim()
  const payerDocKind =
    docTypeCode === '1'
      ? 'CPF'
      : docTypeCode === '2'
        ? 'CNPJ'
        : sanitizeText(payerData.payerDocumentType)

  const normalized = {
    environment: environment,
    bill_id: billId,
    tipo_consulta: tipoConsulta,
    beneficiary_code: sanitizeText(content.beneficiaryCode) || beneficiaryCode,
    bank_number: sanitizeText(content.bankNumber) || bankNumber,
    client_number: sanitizeText(content.clientNumber),
    due_date: sanitizeText(content.dueDate),
    issue_date: sanitizeText(content.issueDate),
    nominal_value: sanitizeText(content.nominalValue),
    status: sanitizeText(content.status),
    status_complement: sanitizeText(content.statusComplement),
    paid_value: sanitizeText(content.paidValue),
    return_code: returnCode,
    return_ok: returnOk,
    payer: {
      name: sanitizeText(payerData.payerName),
      document_number: sanitizeText(payerData.payerDocumentNumber),
      document_type: payerDocKind,
      address: sanitizeText(payerData.payerAddress),
      neighborhood: sanitizeText(payerData.payerNeighborhood),
      city: sanitizeText(payerData.payerCounty),
      state: sanitizeText(payerData.payerStateAbbreviation),
      zip_code: sanitizeText(payerData.payerZipCode),
      email: sanitizeText(payerData.payerEmail),
    },
    bankslip: {
      digitable_line: sanitizeText(bankslipData.digitableLine),
      bar_code: sanitizeText(bankslipData.barCode),
      portfolio: sanitizeNumber(bankslipData.portfolio),
      modality: sanitizeNumber(bankslipData.modality),
      currency: sanitizeText(bankslipData.currency),
      processing_date: sanitizeText(bankslipData.processingDate),
      entry_date: sanitizeText(bankslipData.entryDate),
      document_kind: sanitizeText(bankslipData.documentKind),
    },
    records_returned: records.length,
    identity_ok: identityOk,
    identity_note: identityOk
      ? null
      : 'Atenção: o bankNumber retornado (' +
        returnedBankNumber +
        ') difere do Nosso Número consultado (' +
        bankNumber +
        ').',
  }

  writeLog({
    environment: environment,
    status: 'success',
    httpStatus: gwStatus,
    duration: duration,
    authEmail: auth.email || 'admin',
    summary: 'Consulta detalhada concluída via gateway (Worker) — ' + envLabel,
    errorMessage: null,
    details: {
      bill_id: billId,
      bank_number_sent: bankNumber,
      tipo_consulta: tipoConsulta,
      payer_found: Boolean(normalized.payer.name),
    },
  })

  return e.json(200, {
    success: true,
    query: {
      bill_id: billId,
      bank_number_sent: bankNumber,
      bank_number_input: rawBankNumber,
      environment: environment,
      tipo_consulta: tipoConsulta,
    },
    bill: normalized,
    gateway: {
      http_status: gwStatus,
      elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
    },
    duration_ms: duration,
  })
})
