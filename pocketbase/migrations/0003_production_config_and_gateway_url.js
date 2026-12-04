// pocketbase/migrations/0003_production_config_and_gateway_url.js (v0.0.12)
// 1. Normaliza gateway_url já cadastrados com sufixo de rota (ex.: .../auth/token),
//    que causava chamadas duplicadas /auth/token/auth/token (HTTP 404 no teste).
// 2. Garante a existência do registro de configuração de PRODUÇÃO em santander_configs,
//    com convênio 006261558 (produção) e gateway padrão do projeto. Sem Client ID/Secret:
//    em produção as credenciais bancárias vivem apenas no Cloudflare Worker.
migrate(
  (app) => {
    const col = app.findCollectionByNameOrId('santander_configs')

    // --- 1. Normalização de gateway_url em TODAS as configurações ---
    const ROUTE_SUFFIXES = [
      '/production/auth/token',
      '/auth/token',
      '/production/bills',
      '/bills',
      '/production',
    ]
    const all = app.findRecordsByFilter('santander_configs', '', '-created', 500, 0)
    for (const rec of all) {
      let url = (rec.getString('gateway_url') || '').trim()
      if (!url) continue
      let changed = false
      let next = url
      // remove barras finais e qualquer sufixo de rota conhecido (repetido ou não)
      for (const suffix of ROUTE_SUFFIXES) {
        while (next.toLowerCase().endsWith(suffix)) {
          next = next.slice(0, next.length - suffix.length).replace(/\/+$/, '')
          changed = true
        }
      }
      if (changed) {
        rec.set('gateway_url', next)
        app.save(rec)
      }
    }

    // --- 2. Seed/refresh da configuração de PRODUÇÃO (idempotente) ---
    let prod = null
    try {
      prod = app.findFirstRecordByFilter('santander_configs', "environment = 'production'")
    } catch (_) {}
    if (!prod) {
      prod = new Record(col)
      prod.set('environment', 'production')
      prod.set('is_active', true)
      prod.set('last_connection_status', 'never_tested')
      prod.set(
        'last_connection_message',
        'Configuração de Produção criada. Realize um teste de conexão via gateway.',
      )
      app.save(prod)
    }
    if (!prod.getString('name')) prod.set('name', 'Santander Produção')
    if (!prod.getString('beneficiary_code')) prod.set('beneficiary_code', '006261558')
    const prodGw = (prod.getString('gateway_url') || '').trim()
    if (!prodGw)
      prod.set('gateway_url', 'https://mhmixx-boletos-gateway.bruniera-tecnologia.workers.dev')
    if (!prod.getString('last_connection_status')) {
      prod.set('last_connection_status', 'never_tested')
      prod.set('last_connection_message', 'Nenhum teste de conexão realizado ainda.')
    }
    app.save(prod)
  },
  (app) => {
    // Reversão: remove apenas o registro de produção criado por esta migração
    try {
      const prod = app.findFirstRecordByFilter('santander_configs', "environment = 'production'")
      if (prod && prod.getString('name') === 'Santander Produção') {
        app.delete(prod)
      }
    } catch (_) {}
  },
)
