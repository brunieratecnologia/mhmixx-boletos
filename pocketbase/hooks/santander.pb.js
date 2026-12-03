// pocketbase/hooks/santander.pb.js
// Rotas administrativas para integração Santander (v0.0.1) sob /backend/v1/santander/*
// NOTA: PocketBase JSVM executa callbacks em pools isoladas, portanto todas as funções auxiliares
// e lógica são implementadas inline dentro do corpo de cada callback routerAdd.

/**
 * 1. GET /backend/v1/santander/status
 */
routerAdd('GET', '/backend/v1/santander/status', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  let config = null
  try {
    config = e.app.findFirstRecordByFilter('santander_configs', "environment = 'sandbox'")
  } catch (_) {}

  const hasClientSecret = !!(
    $os.getenv('SANTANDER_CLIENT_SECRET') || $secrets.has('SANTANDER_CLIENT_SECRET')
  )
  const hasCertPem = !!($os.getenv('SANTANDER_CERT_PEM') || $secrets.has('SANTANDER_CERT_PEM'))
  const hasKeyPem = !!($os.getenv('SANTANDER_KEY_PEM') || $secrets.has('SANTANDER_KEY_PEM'))
  const hasPfx = !!($os.getenv('SANTANDER_CERT_PFX') || $secrets.has('SANTANDER_CERT_PFX'))

  let certType = 'Nenhum'
  if (hasPfx) certType = 'PFX/PKCS12'
  else if (hasCertPem) certType = 'PEM'

  const secretsConfigured = {
    client_secret_present: hasClientSecret,
    certificate_present: hasCertPem || hasPfx,
    private_key_present: hasKeyPem || hasPfx,
    type: certType,
    gateway_token_present: !!(
      $os.getenv('SANTANDER_GATEWAY_TOKEN') || $secrets.has('SANTANDER_GATEWAY_TOKEN')
    ),
  }

  const mtlsCapability = {
    supported_by_runtime: false,
    reason:
      '$http no PocketBase JS runtime suporta requests HTTP/HTTPS padrão com validação TLS. Suporte a handshake mTLS direto com certificado de cliente exige opções tlsConfig no transporte Go ou intermediário proxy seguro.',
  }

  let lastGatewayTest = null
  try {
    const gwLogs = e.app.findRecordsByFilter(
      'integration_logs',
      "service = 'santander' && operation = 'gateway_test'",
      '-created',
      1,
      0,
    )
    if (gwLogs.length > 0) {
      const last = gwLogs[0]
      lastGatewayTest = {
        status: last.getString('status'),
        http_status: last.getInt('http_status') || null,
        tested_at: new Date(last.getString('created').replace(' ', 'T')).toISOString(),
        summary: last.getString('summary'),
      }
    }
  } catch (_) {}

  return e.json(200, {
    environment: 'sandbox',
    gateway_last_test: lastGatewayTest,
    production_blocked: true,
    production_block_reason:
      'Ambiente de Produção Santander bloqueado na versão 0.0.1 por conformidade e segurança.',
    config: config
      ? {
          id: config.id,
          name: config.getString('name'),
          client_id: config.getString('client_id'),
          beneficiary_code: config.getString('beneficiary_code'),
          gateway_url: config.getString('gateway_url') || '',
          is_active: config.getBool('is_active'),
          last_connection_status: config.getString('last_connection_status') || 'never_tested',
          last_connection_at: config.getString('last_connection_at') || null,
          last_connection_message: config.getString('last_connection_message') || '',
          token_expires_at: config.getString('token_expires_at') || null,
          has_valid_token: !!(
            config.getString('token_expires_at') &&
            new Date(config.getString('token_expires_at')).getTime() > Date.now()
          ),
        }
      : null,
    backend_secrets: secretsConfigured,
    mtls_spike: mtlsCapability,
  })
})

/**
 * 2. POST /backend/v1/santander/save-config
 */
routerAdd('POST', '/backend/v1/santander/save-config', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const data = e.requestInfo().body || {}
  const clientId = (data.client_id || '').trim()
  const beneficiaryCode = (data.beneficiary_code || '').trim()
  const name = (data.name || 'Santander Sandbox').trim()
  const gatewayUrl =
    data.gateway_url === undefined ? undefined : String(data.gateway_url || '').trim()
  if (gatewayUrl && !/^https:\/\/\S+$/.test(gatewayUrl)) {
    throw new BadRequestError('A URL do gateway deve começar com https://')
  }

  let config = null
  try {
    config = e.app.findFirstRecordByFilter('santander_configs', "environment = 'sandbox'")
  } catch (_) {
    const col = e.app.findCollectionByNameOrId('santander_configs')
    config = new Record(col)
    config.set('environment', 'sandbox')
  }

  config.set('name', name)
  config.set('client_id', clientId)
  config.set('beneficiary_code', beneficiaryCode)
  config.set('is_active', true)
  if (gatewayUrl !== undefined) config.set('gateway_url', gatewayUrl)
  e.app.save(config)

  try {
    const logsCol = e.app.findCollectionByNameOrId('integration_logs')
    const log = new Record(logsCol)
    log.set('service', 'santander')
    log.set('operation', 'save_config')
    log.set('environment', 'sandbox')
    log.set('status', 'success')
    log.set('http_status', 200)
    log.set('duration_ms', 0)
    log.set('summary', 'Configurações Santander Sandbox atualizadas')
    log.set('user_email', auth.email || 'admin')
    log.set('details', JSON.stringify({ client_id: clientId, beneficiary_code: beneficiaryCode }))
    e.app.save(log)
  } catch (err) {
    console.error('Erro ao gravar log save_config:', err)
  }

  return e.json(200, {
    success: true,
    message: 'Configurações salvas com sucesso no banco de dados.',
    config: {
      id: config.id,
      name: config.getString('name'),
      client_id: config.getString('client_id'),
      beneficiary_code: config.getString('beneficiary_code'),
      environment: 'sandbox',
    },
  })
})

/**
 * 3. POST /backend/v1/santander/token
 */
routerAdd('POST', '/backend/v1/santander/token', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const startTime = Date.now()

  let config = null
  try {
    config = e.app.findFirstRecordByFilter('santander_configs', "environment = 'sandbox'")
  } catch (_) {}

  const clientId = config ? config.getString('client_id') : ''
  const clientSecret =
    $os.getenv('SANTANDER_CLIENT_SECRET') ||
    ($secrets.has('SANTANDER_CLIENT_SECRET') ? $secrets.get('SANTANDER_CLIENT_SECRET') : '')

  if (!clientId) {
    throw new BadRequestError('Client ID não configurado no painel Santander.')
  }

  // Se não tem Client Secret cadastrado no cofre
  if (!clientSecret) {
    const duration = Date.now() - startTime
    const errSummary =
      'Client Secret Santander não encontrado no cofre do backend (SANTANDER_CLIENT_SECRET).'
    if (config) {
      config.set('last_connection_status', 'error')
      config.set('last_connection_at', new Date().toISOString())
      config.set('last_connection_message', errSummary)
      e.app.save(config)
    }

    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'request_token')
      log.set('environment', 'sandbox')
      log.set('status', 'error')
      log.set('http_status', 400)
      log.set('duration_ms', duration)
      log.set('summary', 'Falha ao solicitar Access Token: Secret ausente')
      log.set('user_email', auth.email || 'admin')
      log.set('error_message', errSummary)
      e.app.save(log)
    } catch (_) {}

    return e.json(400, {
      success: false,
      error_code: 'MISSING_CLIENT_SECRET',
      message: errSummary,
      resolution:
        'Configure a variável segura SANTANDER_CLIENT_SECRET nas configurações de ambiente do backend Skip Cloud.',
    })
  }

  // Chamada real HTTPS ao Santander Sandbox
  const tokenUrl = 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'
  const bodyParams =
    'client_id=' +
    encodeURIComponent(clientId) +
    '&client_secret=' +
    encodeURIComponent(clientSecret) +
    '&grant_type=client_credentials'

  let httpResponse = null
  let callError = null

  try {
    httpResponse = $http.send({
      url: tokenUrl,
      method: 'POST',
      body: bodyParams,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      timeout: 25,
    })
  } catch (err) {
    callError = err
  }

  const duration = Date.now() - startTime

  // Se falhou no handshake mTLS ou rede
  if (callError || !httpResponse) {
    const errorMsg = callError ? callError.toString() : 'Nenhuma resposta recebida do Santander'
    const explanation =
      'A conexão HTTPS direta com o Santander Sandbox requer autenticação mTLS (certificado digital de cliente ICP-Brasil no handshake). Detalhes do erro no transporte: ' +
      errorMsg

    if (config) {
      config.set('last_connection_status', 'error')
      config.set('last_connection_at', new Date().toISOString())
      config.set(
        'last_connection_message',
        'Erro mTLS Santander Sandbox: ' + errorMsg.substring(0, 180),
      )
      e.app.save(config)
    }

    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'request_token')
      log.set('environment', 'sandbox')
      log.set('status', 'error')
      log.set('http_status', 502)
      log.set('duration_ms', duration)
      log.set('summary', 'Falha de handshake mTLS com Santander Sandbox')
      log.set('user_email', auth.email || 'admin')
      log.set('error_message', errorMsg)
      log.set(
        'details',
        JSON.stringify({
          endpoint: tokenUrl,
          client_id: clientId,
          reason: 'mTLS handshake failure',
        }),
      )
      e.app.save(log)
    } catch (_) {}

    return e.json(502, {
      success: false,
      error_code: 'SANTANDER_MTLS_FAILED',
      message: 'Falha no handshake mTLS com o Santander Sandbox.',
      technical_details: explanation,
      resolution:
        'Conforme a especificação, a API Santander exige mTLS com certificado ICP-Brasil. O ponto de integração está isolado e registrado no log. Requer certificado carregado ou gateway mTLS intermediário dedicado para o túnel bancário.',
      endpoint: tokenUrl,
      duration_ms: duration,
    })
  }

  const statusCode = httpResponse.statusCode
  const rawBody = httpResponse.raw || ''

  let parsedBody = {}
  try {
    parsedBody = JSON.parse(rawBody)
  } catch (_) {
    parsedBody = { raw_summary: rawBody.substring(0, 300) }
  }

  if (statusCode >= 200 && statusCode < 300 && parsedBody && parsedBody.access_token) {
    const expiresIn = Number(parsedBody.expires_in) || 900
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString()

    if (config) {
      config.set('token_expires_at', expiresAt)
      config.set('token_cached', 'VALID')
      config.set('last_connection_status', 'success')
      config.set('last_connection_at', new Date().toISOString())
      config.set('last_connection_message', 'Token obtido com sucesso. Válido até ' + expiresAt)
      e.app.save(config)
    }

    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'request_token')
      log.set('environment', 'sandbox')
      log.set('status', 'success')
      log.set('http_status', statusCode)
      log.set('duration_ms', duration)
      log.set('summary', 'Access Token Santander Sandbox obtido com sucesso')
      log.set('user_email', auth.email || 'admin')
      log.set(
        'details',
        JSON.stringify({
          expires_in: expiresIn,
          expires_at: expiresAt,
          token_type: parsedBody.token_type,
        }),
      )
      e.app.save(log)
    } catch (_) {}

    return e.json(200, {
      success: true,
      message: 'Access Token obtido com sucesso no Santander Sandbox.',
      expires_in: expiresIn,
      expires_at: expiresAt,
      token_type: parsedBody.token_type || 'Bearer',
      sanitized_token:
        parsedBody.access_token.substring(0, 8) + '...' + parsedBody.access_token.slice(-4),
      duration_ms: duration,
    })
  } else {
    const errMessage =
      (parsedBody && (parsedBody.error_description || parsedBody.error || parsedBody.message)) ||
      'Erro HTTP ' + statusCode + ' retornado pelo Santander'

    if (config) {
      config.set('last_connection_status', 'error')
      config.set('last_connection_at', new Date().toISOString())
      config.set('last_connection_message', String(errMessage).substring(0, 180))
      e.app.save(config)
    }

    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'request_token')
      log.set('environment', 'sandbox')
      log.set('status', 'error')
      log.set('http_status', statusCode)
      log.set('duration_ms', duration)
      log.set('summary', 'Santander Sandbox rejeitou autenticação')
      log.set('user_email', auth.email || 'admin')
      log.set('error_message', String(errMessage))
      e.app.save(log)
    } catch (_) {}

    return e.json(statusCode || 400, {
      success: false,
      error_code: 'SANTANDER_AUTH_REJECTED',
      http_status: statusCode,
      message: 'O servidor Santander Sandbox retornou um erro na autenticação.',
      details: parsedBody,
      duration_ms: duration,
    })
  }
})

/**
 * 4. POST /backend/v1/santander/test-connection
 */
routerAdd('POST', '/backend/v1/santander/test-connection', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const startTime = Date.now()

  let config = null
  try {
    config = e.app.findFirstRecordByFilter('santander_configs', "environment = 'sandbox'")
  } catch (_) {}

  const clientId = config ? config.getString('client_id') : ''
  const hasClientSecret = !!(
    $os.getenv('SANTANDER_CLIENT_SECRET') || $secrets.has('SANTANDER_CLIENT_SECRET')
  )

  if (!clientId) {
    return e.json(400, {
      success: false,
      message: 'Configure primeiro o Client ID no painel antes de testar a conexão.',
    })
  }

  const testUrl = 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'
  let callResult = null
  let testError = null

  try {
    callResult = $http.send({
      url: testUrl,
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      timeout: 10,
    })
  } catch (err) {
    testError = err
  }

  const duration = Date.now() - startTime
  const isReachable = callResult && callResult.statusCode > 0
  const summary = isReachable
    ? 'Host Santander Sandbox alcançado (HTTP ' + callResult.statusCode + ')'
    : 'Host Santander Sandbox inalcançável: ' + (testError ? testError.toString() : 'Erro de rede')

  if (config) {
    config.set('last_connection_at', new Date().toISOString())
    config.set('last_connection_status', isReachable ? 'pending' : 'error')
    config.set('last_connection_message', summary)
    e.app.save(config)
  }

  try {
    const logsCol = e.app.findCollectionByNameOrId('integration_logs')
    const log = new Record(logsCol)
    log.set('service', 'santander')
    log.set('operation', 'test_connection')
    log.set('environment', 'sandbox')
    log.set('status', isReachable ? 'info' : 'error')
    log.set('http_status', callResult ? callResult.statusCode : 0)
    log.set('duration_ms', duration)
    log.set('summary', summary)
    log.set('user_email', auth.email || 'admin')
    if (testError) log.set('error_message', testError.toString())
    log.set(
      'details',
      JSON.stringify({
        host: 'trust-sandbox.api.santander.com.br',
        client_secret_configured: hasClientSecret,
        http_code: callResult ? callResult.statusCode : null,
      }),
    )
    e.app.save(log)
  } catch (_) {}

  return e.json(200, {
    success: isReachable,
    reachable: isReachable,
    http_status: callResult ? callResult.statusCode : 0,
    host: 'trust-sandbox.api.santander.com.br',
    duration_ms: duration,
    client_secret_configured: hasClientSecret,
    message: summary,
    notes: 'A resposta confirma que o DNS e a rota de rede para o ambiente Sandbox estão ativos.',
  })
})

/**
 * 5. POST /backend/v1/santander/consult-bill
 */
routerAdd('POST', '/backend/v1/santander/consult-bill', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const startTime = Date.now()
  const data = e.requestInfo().body || {}

  const bankNumber = (data.bank_number || data.bankNumber || '').trim()
  let beneficiaryCode = (data.beneficiary_code || data.beneficiaryCode || '').trim()

  if (!bankNumber) {
    throw new BadRequestError('Informe o bankNumber (número do boleto no banco) para a consulta.')
  }

  let config = null
  try {
    config = e.app.findFirstRecordByFilter('santander_configs', "environment = 'sandbox'")
  } catch (_) {}

  const clientId = config ? config.getString('client_id') : ''
  if (!beneficiaryCode && config) {
    beneficiaryCode = config.getString('beneficiary_code')
  }

  if (!clientId) {
    throw new BadRequestError('Client ID não configurado no painel Santander.')
  }
  if (!beneficiaryCode) {
    throw new BadRequestError('Código do convênio (beneficiaryCode) não informado.')
  }

  const billQueryUrl =
    'https://trust-sandbox.api.santander.com.br/collection_bill_management/v2/bills?' +
    'beneficiaryCode=' +
    encodeURIComponent(beneficiaryCode) +
    '&bankNumber=' +
    encodeURIComponent(bankNumber)

  let httpResponse = null
  let callError = null

  try {
    httpResponse = $http.send({
      url: billQueryUrl,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Application-Key': clientId,
      },
      timeout: 25,
    })
  } catch (err) {
    callError = err
  }

  const duration = Date.now() - startTime

  if (callError || !httpResponse) {
    const errorMsg = callError ? callError.toString() : 'Nenhuma resposta da API Santander'
    try {
      const logsCol = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(logsCol)
      log.set('service', 'santander')
      log.set('operation', 'consult_bill')
      log.set('environment', 'sandbox')
      log.set('status', 'error')
      log.set('http_status', 502)
      log.set('duration_ms', duration)
      log.set('summary', 'Falha na consulta de boleto no Santander Sandbox')
      log.set('user_email', auth.email || 'admin')
      log.set('error_message', errorMsg)
      log.set(
        'details',
        JSON.stringify({
          beneficiary_code: beneficiaryCode,
          bank_number: bankNumber,
          endpoint: billQueryUrl,
        }),
      )
      e.app.save(log)
    } catch (_) {}

    return e.json(502, {
      success: false,
      error_code: 'SANTANDER_API_ERROR',
      message: 'Falha ao consultar boleto no Santander Sandbox.',
      technical_details: errorMsg,
      query_params: {
        beneficiaryCode: beneficiaryCode,
        bankNumber: bankNumber,
      },
      endpoint: billQueryUrl,
      duration_ms: duration,
      resolution: 'Verifique a conectividade com o Sandbox Santander e a autorização mTLS.',
    })
  }

  const statusCode = httpResponse.statusCode
  const rawBody = httpResponse.raw || ''

  let parsed = null
  try {
    parsed = JSON.parse(rawBody)
  } catch (_) {
    parsed = { raw_body: rawBody.substring(0, 1000) }
  }

  try {
    const logsCol = e.app.findCollectionByNameOrId('integration_logs')
    const log = new Record(logsCol)
    log.set('service', 'santander')
    log.set('operation', 'consult_bill')
    log.set('environment', 'sandbox')
    log.set('status', statusCode >= 200 && statusCode < 300 ? 'success' : 'warning')
    log.set('http_status', statusCode)
    log.set('duration_ms', duration)
    log.set('summary', 'Consulta de boleto Santander finalizada (HTTP ' + statusCode + ')')
    log.set('user_email', auth.email || 'admin')
    if (statusCode >= 400) log.set('error_message', 'HTTP ' + statusCode)
    log.set(
      'details',
      JSON.stringify({
        beneficiary_code: beneficiaryCode,
        bank_number: bankNumber,
        status_code: statusCode,
      }),
    )
    e.app.save(log)
  } catch (_) {}

  return e.json(statusCode, {
    success: statusCode >= 200 && statusCode < 300,
    http_status: statusCode,
    query: {
      beneficiaryCode: beneficiaryCode,
      bankNumber: bankNumber,
      environment: 'sandbox',
    },
    result: parsed,
    duration_ms: duration,
  })
})
