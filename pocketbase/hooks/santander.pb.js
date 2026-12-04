// pocketbase/hooks/santander.pb.js (v0.0.12)
// Rotas administrativas da integração Santander sob /backend/v1/santander/*.
// v0.0.12: todas as rotas operam por AMBIENTE (sandbox | production) — cada
// ambiente tem sua própria linha em santander_configs, com dados, status,
// token e logs independentes. Em PRODUÇÃO não há Client ID/Secret no Skip:
// as credenciais bancárias vivem apenas no Cloudflare Worker (secrets
// SANTANDER_PROD_CLIENT_ID / SANTANDER_PROD_CLIENT_SECRET). O gateway_url é
// normalizado antes do uso para evitar caminhos duplicados do tipo
// /auth/token/auth/token (HTTP 404).
// Rotas do Worker: Sandbox POST /auth/token + GET /bills;
// Produção POST /production/auth/token + GET /production/bills.
// IMPORTANTE: o JSVM do PocketBase executa callbacks em pools isoladas —
// toda a lógica vive INLINE dentro do corpo de cada callback (sem helpers
// top-level), conforme exigido pela plataforma.

// ---------- 1. GET /backend/v1/santander/status ----------

routerAdd('GET', '/backend/v1/santander/status', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const q = e.requestInfo().query || {}
  const environment = String(q.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const isProd = environment === 'production'
  const envLabel = isProd ? 'Produção' : 'Sandbox'

  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {
    config = null
  }

  const hasSecret = (name) => {
    try {
      return !!$os.getenv(name)
    } catch (_) {
      return false
    }
  }

  const secretsConfigured = {
    client_secret_present: !isProd && hasSecret('SANTANDER_CLIENT_SECRET'),
    certificate_present:
      !isProd && (hasSecret('SANTANDER_CERT_PEM') || hasSecret('SANTANDER_CERT_PFX')),
    private_key_present:
      !isProd && (hasSecret('SANTANDER_KEY_PEM') || hasSecret('SANTANDER_CERT_PFX')),
    type: isProd
      ? 'Gerenciado pelo Cloudflare Worker'
      : hasSecret('SANTANDER_CERT_PFX')
        ? 'PFX/PKCS12'
        : hasSecret('SANTANDER_CERT_PEM')
          ? 'PEM'
          : 'Nenhum',
    gateway_token_present: hasSecret('SANTANDER_GATEWAY_TOKEN'),
  }

  // Último teste via gateway DESTE ambiente (log com environment desta linha)
  let lastGatewayTest = null
  try {
    const gwLogs = e.app.findRecordsByFilter(
      'integration_logs',
      "service = 'santander' && operation = 'gateway_test' && environment = '" + environment + "'",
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

  const hasGatewayUrl = !!(config && (config.getString('gateway_url') || '').trim())

  return e.json(200, {
    environment: environment,
    environment_label: envLabel,
    production_blocked: false, // v0.0.12: consulta de boletos reais liberada em Produção
    config: config
      ? {
          id: config.id,
          name: config.getString('name'),
          environment: environment,
          environment_label: envLabel,
          client_id: isProd ? '' : config.getString('client_id'),
          client_id_managed_by_worker: isProd,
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
    ready_for_test: isProd
      ? hasGatewayUrl
      : !!(config && (config.getString('client_id') || '').trim()),
    backend_secrets: secretsConfigured,
    last_gateway_test: lastGatewayTest,
    mtls_spike: {
      supported_by_runtime: false,
      reason:
        'O mTLS com certificado ICP-Brasil é executado pelo gateway Cloudflare Worker (binding MTLS_CERT), não pelo backend Skip.',
    },
  })
})

// ---------- 2. POST /backend/v1/santander/save-config ----------

routerAdd('POST', '/backend/v1/santander/save-config', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const data = e.requestInfo().body || {}
  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const isProd = environment === 'production'
  const envLabel = isProd ? 'Produção' : 'Sandbox'

  const clientId = (data.client_id || '').trim()
  const beneficiaryCode = (data.beneficiary_code || '').trim()
  const name = (data.name || (isProd ? 'Santander Produção' : 'Santander Sandbox')).trim()
  const gatewayUrl =
    data.gateway_url === undefined ? undefined : String(data.gateway_url || '').trim()

  // Normaliza a URL: remove sufixos de rota (/auth/token, /bills, com /production)
  // e barra final — evita caminhos duplicados (HTTP 404).
  const normalizeGatewayUrl = (raw) => {
    let url = String(raw || '').trim()
    if (!url) return ''
    url = url.replace(/\/+$/, '')
    url = url.replace(/\/(production\/)?(auth\/token|bills)$/i, '')
    return url
  }

  if (gatewayUrl && !/^https:\/\/\S+$/i.test(normalizeGatewayUrl(gatewayUrl))) {
    throw new BadRequestError('A URL do gateway deve começar com https://')
  }

  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {
    config = null
  }
  if (!config) {
    const col = e.app.findCollectionByNameOrId('santander_configs')
    config = new Record(col)
    config.set('environment', environment)
  }

  config.set('name', name)
  if (isProd) {
    config.set('client_id', '') // Client ID bancário de produção vive só no Worker
  } else {
    config.set('client_id', clientId)
  }
  if (beneficiaryCode) {
    if (!/^\d{1,9}$/.test(beneficiaryCode)) {
      throw new BadRequestError(
        'Código do convênio inválido: use somente dígitos (até 9 posições).',
      )
    }
    config.set('beneficiary_code', beneficiaryCode)
  }
  config.set('is_active', true)
  if (gatewayUrl !== undefined) config.set('gateway_url', normalizeGatewayUrl(gatewayUrl))
  e.app.save(config)

  try {
    const col = e.app.findCollectionByNameOrId('integration_logs')
    const log = new Record(col)
    log.set('service', 'santander')
    log.set('environment', environment)
    log.set('operation', 'save_config')
    log.set('status', 'success')
    log.set('http_status', 200)
    log.set('duration_ms', 0)
    log.set('summary', 'Configurações Santander ' + envLabel + ' atualizadas')
    log.set('user_email', (auth && auth.email) || 'admin')
    log.set(
      'details',
      JSON.stringify({
        beneficiary_code: config.getString('beneficiary_code'),
        gateway_url_configured: !!(config.getString('gateway_url') || '').trim(),
        client_id_managed_by_worker: isProd,
      }),
    )
    e.app.save(log)
  } catch (err) {
    console.error('Erro ao gravar log de integração:', err)
  }

  return e.json(200, {
    success: true,
    message: 'Configurações de ' + envLabel + ' salvas com sucesso.',
    config: {
      id: config.id,
      name: config.getString('name'),
      environment: environment,
      client_id: isProd ? '' : config.getString('client_id'),
      client_id_managed_by_worker: isProd,
      beneficiary_code: config.getString('beneficiary_code'),
      gateway_url: config.getString('gateway_url') || '',
    },
  })
})

// ---------- 3. POST /backend/v1/santander/token ----------
// Solicita um token AO WORKER, na rota do ambiente. Em Produção o backend
// não precisa de credenciais bancárias: o Worker injeta os secrets dele.

routerAdd('POST', '/backend/v1/santander/token', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const started = Date.now()
  const data = e.requestInfo().body || {}
  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const isProd = environment === 'production'
  const envLabel = isProd ? 'Produção' : 'Sandbox'

  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {
    config = null
  }
  if (!config) {
    throw new BadRequestError('Configuração Santander ' + envLabel + ' não encontrada.')
  }

  // Normaliza a URL: remove sufixos de rota e barra final (evita 404).
  const normalizeGatewayUrl = (raw) => {
    let url = String(raw || '').trim()
    if (!url) return ''
    url = url.replace(/\/+$/, '')
    url = url.replace(/\/(production\/)?(auth\/token|bills)$/i, '')
    return url
  }
  const gatewayBase = normalizeGatewayUrl(config.getString('gateway_url'))
  const gatewayRoute = gatewayBase + (isProd ? '/production' : '') + '/auth/token'

  if (isProd) {
    // Produção: autenticação SEMPRE via gateway (credenciais no Worker)
    try {
      const res = $http.send({
        url: gatewayRoute,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + ($os.getenv('SANTANDER_GATEWAY_TOKEN') || ''),
        },
        timeout: 30,
      })
      const duration = Date.now() - started
      let body = {}
      try {
        body = res.json
      } catch (_) {}
      const ok = res.statusCode === 200 && body.access_token
      config.set('token_expires_at', body.expires_at || '')
      config.set('last_connection_status', ok ? 'success' : 'error')
      config.set('last_connection_at', new Date().toISOString().replace('T', ' '))
      config.set(
        'last_connection_message',
        ok
          ? 'Token ' + envLabel + ' obtido via gateway.'
          : 'Falha ao obter token ' + envLabel + ' via gateway.',
      )
      e.app.save(config)
      try {
        const col = e.app.findCollectionByNameOrId('integration_logs')
        const log = new Record(col)
        log.set('service', 'santander')
        log.set('environment', environment)
        log.set('operation', 'token')
        log.set('status', ok ? 'success' : 'error')
        log.set('http_status', res.statusCode)
        log.set('duration_ms', duration)
        log.set(
          'summary',
          ok
            ? 'Token de produção obtido via Cloudflare Worker'
            : 'Falha HTTP ' + res.statusCode + ' ao obter token de produção',
        )
        log.set('user_email', (auth && auth.email) || 'admin')
        log.set(
          'details',
          JSON.stringify({ gateway_url: gatewayRoute, error_stage: body.error_stage || null }),
        )
        e.app.save(log)
      } catch (err) {
        console.error('Erro ao gravar log de integração:', err)
      }
      return e.json(ok ? 200 : 502, {
        success: ok,
        message: ok
          ? 'Token de ' + envLabel + ' obtido via gateway.'
          : 'Falha ao obter token via gateway.',
        expires_at: body.expires_at || null,
        expires_in: body.expires_in || null,
        http_status: res.statusCode,
        duration_ms: duration,
        endpoint: gatewayRoute,
      })
    } catch (err) {
      const duration = Date.now() - started
      try {
        const col = e.app.findCollectionByNameOrId('integration_logs')
        const log = new Record(col)
        log.set('service', 'santander')
        log.set('environment', environment)
        log.set('operation', 'token')
        log.set('status', 'error')
        log.set('http_status', 0)
        log.set('duration_ms', duration)
        log.set('summary', 'Erro de rede ao chamar o gateway (' + envLabel + '): ' + err)
        log.set('user_email', (auth && auth.email) || 'admin')
        log.set('details', JSON.stringify({ gateway_url: gatewayRoute }))
        e.app.save(log)
      } catch (err2) {
        console.error('Erro ao gravar log de integração:', err2)
      }
      return e.json(502, {
        success: false,
        message: 'Erro de rede ao chamar o gateway.',
        http_status: 0,
        duration_ms: duration,
        endpoint: gatewayRoute,
      })
    }
  }

  // Sandbox: fluxo direto ao Santander (mantém comportamento homologado)
  const clientId = config.getString('client_id')
  const clientSecret = $os.getenv('SANTANDER_CLIENT_SECRET') || ''
  if (!clientId || !clientSecret) {
    throw new BadRequestError(
      'Client ID ou Client Secret do Sandbox não configurados no backend Skip.',
    )
  }
  const basic = 'Basic ' + clientId + ':' + clientSecret
  try {
    const res = $http.send({
      url: 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: basic,
      },
      body: 'grant_type=client_credentials&scope=cobranca',
      timeout: 30,
    })
    const duration = Date.now() - started
    let body = {}
    try {
      body = res.json
    } catch (_) {}
    const ok = res.statusCode === 200 && body.access_token
    config.set(
      'token_expires_at',
      body.expires_at ? new Date(Date.now() + (body.expires_in || 0) * 1000).toISOString() : '',
    )
    config.set('last_connection_status', ok ? 'success' : 'error')
    config.set('last_connection_at', new Date().toISOString().replace('T', ' '))
    config.set(
      'last_connection_message',
      ok ? 'Token Sandbox obtido.' : 'Falha ao obter token Sandbox.',
    )
    e.app.save(config)
    try {
      const col = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(col)
      log.set('service', 'santander')
      log.set('environment', environment)
      log.set('operation', 'token')
      log.set('status', ok ? 'success' : 'error')
      log.set('http_status', res.statusCode)
      log.set('duration_ms', duration)
      log.set(
        'summary',
        ok
          ? 'Token do Sandbox obtido diretamente'
          : 'Falha HTTP ' + res.statusCode + ' ao obter token Sandbox',
      )
      log.set('user_email', (auth && auth.email) || 'admin')
      log.set('details', JSON.stringify({ flow: 'direct-sandbox' }))
      e.app.save(log)
    } catch (err) {
      console.error('Erro ao gravar log de integração:', err)
    }
    return e.json(ok ? 200 : 502, {
      success: ok,
      message: ok ? 'Token do Sandbox obtido.' : 'Falha ao obter token do Sandbox.',
      expires_in: body.expires_in || null,
      expires_at: config.getString('token_expires_at') || null,
      http_status: res.statusCode,
      duration_ms: duration,
      endpoint: 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token',
    })
  } catch (err) {
    const duration = Date.now() - started
    try {
      const col = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(col)
      log.set('service', 'santander')
      log.set('environment', environment)
      log.set('operation', 'token')
      log.set('status', 'error')
      log.set('http_status', 0)
      log.set('duration_ms', duration)
      log.set('summary', 'Erro de rede no token direto do Sandbox: ' + err)
      log.set('user_email', (auth && auth.email) || 'admin')
      log.set('details', JSON.stringify({}))
      e.app.save(log)
    } catch (err2) {
      console.error('Erro ao gravar log de integração:', err2)
    }
    return e.json(502, {
      success: false,
      message: 'Erro de rede ao obter token do Sandbox.',
      http_status: 0,
      duration_ms: duration,
    })
  }
})

// ---------- 4. POST /backend/v1/santander/test-connection ----------

routerAdd('POST', '/backend/v1/santander/test-connection', (e) => {
  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const started = Date.now()
  const data = e.requestInfo().body || {}
  const environment =
    String(data.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const isProd = environment === 'production'
  const envLabel = isProd ? 'Produção' : 'Sandbox'

  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {
    config = null
  }
  if (!config) {
    throw new BadRequestError('Configuração Santander ' + envLabel + ' não encontrada.')
  }

  // Normaliza a URL: remove sufixos de rota e barra final (evita 404).
  const normalizeGatewayUrl = (raw) => {
    let url = String(raw || '').trim()
    if (!url) return ''
    url = url.replace(/\/+$/, '')
    url = url.replace(/\/(production\/)?(auth\/token|bills)$/i, '')
    return url
  }
  const gatewayBase = normalizeGatewayUrl(config.getString('gateway_url'))
  const gatewayRoute = gatewayBase + (isProd ? '/production' : '') + '/auth/token'

  if (isProd) {
    // Produção: teste = autenticação na rota /production/auth/token do Worker
    try {
      const res = $http.send({
        url: gatewayRoute,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + ($os.getenv('SANTANDER_GATEWAY_TOKEN') + ''),
        },
        timeout: 30,
      })
      const duration = Date.now() - started
      let body = {}
      try {
        body = res.json
      } catch (_) {}
      const ok = res.statusCode === 200 && !!body.access_token
      config.set('last_connection_status', ok ? 'success' : 'error')
      config.set('last_connection_at', new Date().toISOString().replace('T', ' '))
      config.set(
        'last_connection_message',
        ok
          ? 'Conexão de Produção via gateway OK.'
          : 'Falha HTTP ' + res.statusCode + ' na rota de produção do gateway.',
      )
      if (body.expires_at) config.set('token_expires_at', body.expires_at)
      e.app.save(config)
      try {
        const col = e.app.findCollectionByNameOrId('integration_logs')
        const log = new Record(col)
        log.set('service', 'santander')
        log.set('environment', environment)
        log.set('operation', 'test_connection')
        log.set('status', ok ? 'success' : 'error')
        log.set('http_status', res.statusCode)
        log.set('duration_ms', duration)
        log.set(
          'summary',
          ok
            ? 'Teste de conexão Produção OK via gateway'
            : 'Teste de conexão Produção falhou (HTTP ' + res.statusCode + ')',
        )
        log.set('user_email', (auth && auth.email) || 'admin')
        log.set('details', JSON.stringify({ gateway_url: gatewayRoute }))
        e.app.save(log)
      } catch (err) {
        console.error('Erro ao gravar log de integração:', err)
      }
      return e.json(200, {
        success: ok,
        reachable: res.statusCode > 0,
        http_status: res.statusCode,
        host: 'trust-open.api.santander.com.br',
        duration_ms: duration,
        client_secret_configured: true, // gerenciado pelo Worker
        message: ok
          ? 'Conexão com o Santander Produção estabelecida via gateway.'
          : 'Falha na autenticação de Produção via gateway (HTTP ' + res.statusCode + ').',
      })
    } catch (err) {
      const duration = Date.now() - started
      try {
        const col = e.app.findCollectionByNameOrId('integration_logs')
        const log = new Record(col)
        log.set('service', 'santander')
        log.set('environment', environment)
        log.set('operation', 'test_connection')
        log.set('status', 'error')
        log.set('http_status', 0)
        log.set('duration_ms', duration)
        log.set('summary', 'Erro de rede no teste Produção: ' + err)
        log.set('user_email', (auth && auth.email) || 'admin')
        log.set('details', JSON.stringify({ gateway_url: gatewayRoute }))
        e.app.save(log)
      } catch (err2) {
        console.error('Erro ao gravar log de integração:', err2)
      }
      return e.json(200, {
        success: false,
        reachable: false,
        http_status: 0,
        host: 'trust-open.api.santander.com.br',
        duration_ms: duration,
        client_secret_configured: true,
        message: 'Erro de rede ao chamar o gateway de Produção.',
      })
    }
  }

  // Sandbox: mantém o teste direto homologado (sem credencial no Worker)
  const clientId = config.getString('client_id')
  const clientSecret = $os.getenv('SANTANDER_CLIENT_SECRET') || ''
  const clientSecretConfigured = !!(clientId && clientSecret)
  try {
    const res = $http.send({
      url: 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'Basic ' + clientId + ':' + clientSecret,
      },
      body: 'grant_type=client_credentials&scope=cobranca',
      timeout: 20,
    })
    const duration = Date.now() - started
    const ok = res.statusCode === 200
    let body = {}
    try {
      body = res.json
    } catch (_) {}
    if (ok && body.expires_in) {
      config.set('token_expires_at', new Date(Date.now() + body.expires_in * 1000).toISOString())
    }
    config.set('last_connection_status', ok ? 'success' : 'error')
    config.set('last_connection_at', new Date().toISOString().replace('T', ' '))
    config.set(
      'last_connection_message',
      ok ? 'Conexão Sandbox OK.' : 'Falha HTTP ' + res.statusCode + ' no teste Sandbox.',
    )
    e.app.save(config)
    try {
      const col = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(col)
      log.set('service', 'santander')
      log.set('environment', environment)
      log.set('operation', 'test_connection')
      log.set('status', ok ? 'success' : 'error')
      log.set('http_status', res.statusCode)
      log.set('duration_ms', duration)
      log.set(
        'summary',
        ok
          ? 'Teste de conexão Sandbox OK'
          : 'Teste de conexão Sandbox falhou (HTTP ' + res.statusCode + ')',
      )
      log.set('user_email', (auth && auth.email) || 'admin')
      log.set('details', JSON.stringify({ flow: 'direct-sandbox' }))
      e.app.save(log)
    } catch (err) {
      console.error('Erro ao gravar log de integração:', err)
    }
    return e.json(200, {
      success: ok,
      reachable: true,
      http_status: res.statusCode,
      host: 'trust-sandbox.api.santander.com.br',
      duration_ms: duration,
      client_secret_configured: clientSecretConfigured,
      message: ok
        ? 'Conexão com o Sandbox estabelecida.'
        : 'Falha de autenticação no Sandbox (HTTP ' + res.statusCode + ').',
    })
  } catch (err) {
    const duration = Date.now() - started
    try {
      const col = e.app.findCollectionByNameOrId('integration_logs')
      const log = new Record(col)
      log.set('service', 'santander')
      log.set('environment', environment)
      log.set('operation', 'test_connection')
      log.set('status', 'error')
      log.set('http_status', 0)
      log.set('duration_ms', duration)
      log.set('summary', 'Erro de rede no teste Sandbox: ' + err)
      log.set('user_email', (auth && auth.email) || 'admin')
      log.set('details', JSON.stringify({}))
      e.app.save(log)
    } catch (err2) {
      console.error('Erro ao gravar log de integração:', err2)
    }
    return e.json(200, {
      success: false,
      reachable: false,
      http_status: 0,
      host: 'trust-sandbox.api.santander.com.br',
      duration_ms: duration,
      client_secret_configured: clientSecretConfigured,
      message: 'Erro de rede ao testar o Sandbox.',
    })
  }
})
