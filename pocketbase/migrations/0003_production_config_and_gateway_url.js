/// <reference path="../pb_data/types.d.ts" />
/**
 * 0003 — v0.0.12: config de Produção independente + normalização de gateway_url.
 * - Cria o record "santander_configs" de Produção (se não existir) com campos required preenchidos.
 * - Normaliza URLs do gateway previamente cadastradas: remove sufixos /auth/token, /bills,
 *   /production/auth/token, /production/bills e barra final; corrige o domínio.
 */
migrate(
  (app) => {
    const collection = app.findCollectionByNameOrId('santander_configs')

    // 1) Normaliza gateway_url nos records existentes (remove sufixos de rota e barra final).
    const records = app.findRecordsByFilter(collection.id, 'gateway_url != ""', '', 200, 0)
    for (const rec of records) {
      const normalized = normalizeGatewayUrl(rec.getString('gateway_url'))
      if (normalized !== rec.getString('gateway_url')) {
        rec.set('gateway_url', normalized)
        app.save(rec)
      }
    }

    // 2) Garante o record de Produção com todos os campos required preenchidos.
    let prod = null
    try {
      prod = app.findFirstRecordByFilter(collection.id, "environment = 'production'")
    } catch (e) {
      prod = null
    }
    if (!prod) {
      const prodRecord = new Record(collection)
      prodRecord.set('name', 'Santander Produção (convênio 006261558)')
      prodRecord.set('environment', 'production')
      prodRecord.set('client_id', '')
      prodRecord.set('beneficiary_code', '006261558')
      prodRecord.set(
        'gateway_url',
        'https://mhmixx-boletos-gateway.bruniera-tecnologia.workers.dev',
      )
      prodRecord.set('last_connection_status', 'never_tested')
      prodRecord.set('last_connection_message', 'Configuração de produção criada pela v0.0.12.')
      app.save(prodRecord)
    } else if (!prod.getString('beneficiary_code')) {
      prod.set('beneficiary_code', '006261558')
      app.save(prod)
    }

    function normalizeGatewayUrl(raw) {
      if (!raw) return ''
      let url = String(raw).trim()
      url = url.replace(/\/(production\/)?(auth\/token|bills)\/?$/i, '')
      if (url.endsWith('/')) url = url.slice(0, -1)
      url = url.replace('bruniera-techologia.workers.dev', 'bruniera-tecnologia.workers.dev')
      return url
    }
  },
  (app) => {
    // Reversão: remove o record de Produção criado pela migração.
    const collection = app.findCollectionByNameOrId('santander_configs')
    try {
      const prod = app.findFirstRecordByFilter(collection.id, "environment = 'production'")
      if (prod) {
        app.delete(prod)
      }
    } catch (e) {
      // nada a reverter
    }
  },
)
