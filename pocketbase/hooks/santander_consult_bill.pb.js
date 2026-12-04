// pocketbase/hooks/santander_consult_bill.pb.js
// Consulta individual de boleto pelo Nosso Número (ETAPA 03.1, v0.0.9; produção na
// ETAPA 04, v0.0.10). Fluxo: painel → backend Skip (esta rota) → Worker mTLS → Santander.
// ETAPA 04: body { environment?: 'sandbox' | 'production' } escolhe a rota do Worker
// (/bills ou /production/bills, destino fixo trust-open na produção) e a validação do
// Nosso Número: Sandbox até 8 dígitos; Produção 1 a 12 dígitos SEM dígito verificador
// (zeros à esquerda removidos AQUI, no lado Skip — ex.: 000000002558-5 → enviar 2558).
// Nenhum segredo/token vai ao frontend ou aos logs; resposta sanitizada antes de sair.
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
    return out.length > 200 ? out.slice(0, 200) + '…' : out
  }

  function sanitizeNumber(value) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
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
      log.set('operation', 'consult_bill')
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

  // --- validação de entrada ---
  const startTime = Date.now()
  const data = e.requestInfo().body || {}

  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const envLabel = environment === 'production' ? 'Produção' : 'Sandbox'

  let bankNumber = String(data.bank_number || data.bankNumber || '').trim()
  let beneficiaryCode = String(data.beneficiary_code || data.beneficiaryCode || '').trim()

  if (!bankNumber) {
    throw new BadRequestError('Informe o Nosso Número (bankNumber) do boleto para consultar.')
  }

  if (environment === 'production') {
    // Produção: aceita "2558", "000000002558" ou "000000002558-5" (DV descartado).
    // O envio ao Worker é sempre SEM dígito verificador e SEM zeros à esquerda;
    // o Worker valida 1 a 12 dígitos (Banknumber sem DV, conforme Especificação).
    const core = String(bankNumber).split('-')[0].replace(/^0+/, '')
    if (!/^\d{1,12}$/.test(core)) {
      throw new BadRequestError(
        'Nosso Número inválido para produção: informe de 1 a 12 dígitos, sem dígito verificador (ex.: 000000002558-5 → 2558).',
      )
    }
    bankNumber = core
  } else if (!/^\d{1,8}$/.test(bankNumber)) {
    throw new BadRequestError(
      'Nosso Número inválido: use somente dígitos, até 8 posições no Sandbox Santander.',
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

  const gatewayToken =
    $os.getenv('SANTANDER_GATEWAY_TOKEN') ||
    ($secrets.has('SANTANDER_GATEWAY_TOKEN') ? $secrets.get('SANTANDER_GATEWAY_TOKEN') : '')
  if (!gatewayToken) {
    throw new BadRequestError(
      'Token do gateway não configurado (secret SANTANDER_GATEWAY_TOKEN). Configure no cofre Skip.',
    )
  }

  // Normaliza a URL: remove sufixo de rota salvo por engano (/auth/token, /bills…)
  // e barra final — evita caminhos duplicados do tipo /bills/auth/token (404).
  const gatewayBase = gatewayUrl
    .replace(/\/+$/, '')
    .replace(/\/(production\/)?(auth\/token|bills)$/i, '')
  const gatewayEndpoint =
    gatewayBase +
    (environment === 'production' ? '/production/bills' : '/bills') +
    '?beneficiaryCode=' +
    encodeURIComponent(beneficiaryCode) +
    '&bankNumber=' +
    encodeURIComponent(bankNumber)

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
        bank_number: bankNumber,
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
  try {
    gwBody = JSON.parse(gwRes.raw || '')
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
        bank_number: bankNumber,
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
      },
      duration_ms: duration,
    })
  }

  // --- Sucesso: normaliza o boleto devolvido pelo Worker/Santander ---
  const bill = gwBody.bill && typeof gwBody.bill === 'object' ? gwBody.bill : {}
  const content = bill._content && typeof bill._content === 'object' ? bill._content : {}

  const payerDoc = String(content.documentNumber || '').trim()
  const payerDocKind = payerDoc.length === 11 ? 'CPF' : payerDoc.length === 14 ? 'CNPJ' : null

  const normalized = {
    environment: environment,
    beneficiary_code:
      sanitizeText(content.beneficiaryCode) ||
      sanitizeText(bill.beneficiaryCode) ||
      beneficiaryCode,
    bank_number: sanitizeText(content.bankNumber) || bankNumber,
    client_number: sanitizeText(content.clientNumber),
    bill_id: sanitizeText(bill.id || content.id),
    payer_name: sanitizeText(content.payerName || content.nomePagador),
    payer_document: payerDoc || null,
    payer_document_kind: payerDocKind,
    your_number: sanitizeText(content.seuNumero || content.yourNumber),
    issue_date: sanitizeText(content.issueDate),
    due_date: sanitizeText(content.dueDate),
    nominal_value: sanitizeText(content.nominalValue),
    status: sanitizeText(content.status),
    status_complement: sanitizeText(content.statusComplement),
    paid_value: sanitizeText(content.paidValue),
    paid_date: sanitizeText(content.paymentDate || content.paidDate),
    return_code: sanitizeText(content.returnCode),
    return_message: sanitizeText(content.returnMessage || content.message),
  }

  // Estado de vencimento (somente leitura; não altera nada no Santander).
  const dueDateObj = normalized.due_date ? parseApiDate(normalized.due_date) : null
  const overdue = Boolean(dueDateObj && startOfDay(dueDateObj) < startOfDay(new Date()))

  writeLog({
    environment: environment,
    status: 'success',
    httpStatus: gwStatus,
    duration: duration,
    authEmail: auth.email || 'admin',
    summary: 'Consulta de boleto concluída via gateway (Worker) — ' + envLabel,
    errorMessage: null,
    details: {
      beneficiary_code: beneficiaryCode,
      bank_number: bankNumber,
      bill_status: normalized.status || null,
      due_date: normalized.due_date || null,
      overdue: overdue,
    },
  })

  return e.json(200, {
    success: true,
    query: {
      beneficiary_code: normalized.beneficiary_code,
      bank_number: normalized.bank_number,
      environment: environment,
    },
    bill: normalized,
    overdue: overdue,
    gateway: {
      http_status: gwStatus,
      elapsed_ms: sanitizeNumber(gwBody.elapsed_ms),
    },
    duration_ms: duration,
  })
})
