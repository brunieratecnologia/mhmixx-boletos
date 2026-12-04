// pocketbase/hooks/santander_gateway.pb.js
// Teste de conexão Santander via gateway Cloudflare Worker mTLS (sandbox e produção).
// ETAPA 04 (v0.0.10): body { environment?: 'sandbox' | 'production' } escolhe a rota
// do Worker: /auth/token (Sandbox) ou /production/auth/token (Produção, destino fixo
// trust-open). Logs gravados com o environment real da chamada.
// Fluxo: navegador -> backend Skip Cloud (esta rota) -> Worker -> Santander.
// O Worker NÃO devolve Access Token; interpretamos apenas ok, http_status,
// expires_at e expires_in_seconds. Nenhum segredo é gravado em log ou resposta.
// NOTA: PocketBase JSVM isola callbacks; a lógica fica inline dentro do callback.

/**
 * 6. POST /backend/v1/santander/gateway-test
 */
routerAdd('POST', '/backend/v1/santander/gateway-test', (e) => {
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

  const auth = e.auth
  if (!auth || !auth.id) {
    throw new ForbiddenError('Acesso restrito a administradores autenticados.')
  }

  const startTime = Date.now()
  const bodyData = e.requestInfo().body || {}
  const environment =
    String(bodyData.environment || 'sandbox') === 'production' ? 'production' : 'sandbox'
  const envLabel = environment === 'production' ? 'Produção' : 'Sandbox'

  let config = null
  try {
    config = e.app.findFirstRecordByFilter(
      'santander_configs',
      "environment = '" + environment + "'",
    )
  } catch (_) {}

  const gatewayUrl = config ? (config.getString('gateway_url') || '').trim() : ''
  const gatewayToken =
    $os.getenv('SANTANDER_GATEWAY_TOKEN') ||
    ($secrets.has('SANTANDER_GATEWAY_TOKEN') ? $secrets.get('SANTANDER_GATEWAY_TOKEN') : '')

  if (!gatewayUrl) {
    return e.json(400, {
      success: false,
      error_code: 'GATEWAY_URL_MISSING',
      message: 'Informe e salve a URL do gateway (' + envLabel + ') antes de testar a conexão.',
    })
  }

  if (!gatewayToken) {
    return e.json(400, {
      success: false,
      error_code: 'GATEWAY_TOKEN_MISSING',
      message:
        'SANTANDER_GATEWAY_TOKEN não encontrado no cofre do backend (usado por ambos os ambientes).',
    })
  }

  // Normaliza a URL: remove sufixo de rota salvo por engano (/auth/token, /bills…)
  // e barra final — evita caminhos duplicados do tipo /auth/token/auth/token (404).
  const gatewayBase = gatewayUrl
    .replace(/\/+$/, '')
    .replace(/\/(production\/)?(auth\/token|bills)$/i, '')
  const gatewayHost = gatewayBase.split('/')[2] || 'gateway'
  const gatewayEndpoint =
    gatewayBase + (environment === 'production' ? '/production/auth/token' : '/auth/token')

  let callResult = null
  let callError = null

  try {
    callResult = $http.send({
      url: gatewayEndpoint,
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + gatewayToken,
        Accept: 'application/json',
      },
      timeout: 25,
    })
  } catch (err) {
    callError = err
  }

  const duration = Date.now() - startTime
  const nowIso = new Date().toISOString()

  let outcome = 'error'
  let workerHttp = callResult ? callResult.statusCode : 0
  let santanderHttp = null
  let expiresAt = null
  let expiresIn = null
  let message = ''
  let errorForLog = ''
  let httpForLog = 502
  let parsed = null

  if (callError || !callResult) {
    errorForLog = (callError ? String(callError) : 'Nenhuma resposta do gateway').substring(0, 180)
    message = 'Falha de rede ao alcançar o gateway: ' + errorForLog
  } else {
    try {
      parsed = JSON.parse(callResult.raw || '')
    } catch (_) {
      parsed = null
    }

    const workerOk = workerHttp >= 200 && workerHttp < 300

    if (workerOk && parsed && parsed.ok === true) {
      outcome = 'success'
      santanderHttp = typeof parsed.http_status === 'number' ? parsed.http_status : null
      expiresIn = Number(parsed.expires_in_seconds) > 0 ? Number(parsed.expires_in_seconds) : null
      if (typeof parsed.expires_at === 'string' && parsed.expires_at) {
        expiresAt = parsed.expires_at
      } else if (expiresIn) {
        expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString()
      }
      httpForLog = santanderHttp || workerHttp
      message =
        'Token ' +
        envLabel +
        ' obtido pelo gateway. Válido até ' +
        (expiresAt || 'horário não informado')
    } else if (workerOk && parsed) {
      santanderHttp = typeof parsed.http_status === 'number' ? parsed.http_status : null
      httpForLog = santanderHttp || workerHttp
      errorForLog =
        'Santander ' +
        envLabel +
        ' não emitiu o token (HTTP ' +
        (santanderHttp !== null ? santanderHttp : 'desconhecido') +
        ')'
      message = errorForLog
    } else {
      httpForLog = workerHttp || 502
      errorForLog = 'Gateway recusou a requisição (HTTP ' + workerHttp + ')'
      message = errorForLog
    }
  }

  if (config) {
    config.set('last_connection_status', outcome === 'success' ? 'success' : 'error')
    config.set('last_connection_at', nowIso)
    config.set('last_connection_message', sanitizeText(message) || '')
    if (outcome === 'success' && expiresAt) config.set('token_expires_at', expiresAt)
    e.app.save(config)
  }

  try {
    const logsCol = e.app.findCollectionByNameOrId('integration_logs')
    const log = new Record(logsCol)
    log.set('service', 'santander')
    log.set('operation', 'gateway_test')
    log.set('environment', environment)
    log.set('status', outcome)
    log.set('http_status', httpForLog)
    log.set('duration_ms', duration)
    log.set(
      'summary',
      outcome === 'success'
        ? 'Teste de conexão via gateway concluído: token ' + envLabel + ' obtido'
        : 'Teste de conexão via gateway (' + envLabel + ') falhou',
    )
    log.set('user_email', auth.email || 'admin')
    if (errorForLog) log.set('error_message', sanitizeText(errorForLog))
    log.set(
      'details',
      JSON.stringify({
        gateway_host: gatewayHost,
        gateway_endpoint: environment === 'production' ? '/production/auth/token' : '/auth/token',
        gateway_http_status: workerHttp || null,
        santander_http_status: santanderHttp,
        ok: outcome === 'success',
        expires_at: expiresAt,
        expires_in_seconds: expiresIn,
      }),
    )
    e.app.save(log)
  } catch (_) {}

  return e.json(200, {
    success: outcome === 'success',
    ok: outcome === 'success',
    environment: environment,
    gateway_http_status: workerHttp || null,
    http_status: santanderHttp,
    expires_at: expiresAt,
    expires_in_seconds: expiresIn,
    has_valid_token: outcome === 'success' && !!expiresAt,
    tested_at: nowIso,
    duration_ms: duration,
    message: sanitizeText(message) || message,
  })
})
