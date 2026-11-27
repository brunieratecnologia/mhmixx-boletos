migrate(
  (app) => {
    // 1. Seed admin user (idempotent)
    const users = app.findCollectionByNameOrId('_pb_users_auth_')
    try {
      app.findAuthRecordByEmail('_pb_users_auth_', 'andrebruniera@gmail.com')
    } catch (_) {
      const record = new Record(users)
      record.setEmail('andrebruniera@gmail.com')
      record.setPassword('Skip@Pass')
      record.setVerified(true)
      record.set('name', 'Admin MHMIXX')
      app.save(record)
    }

    // 2. Collection santander_configs (Stores non-secret config: client_id, convenio, environment, active status)
    // Client Secret and private keys/certificates are kept in backend secrets / secure server-side store
    const santanderConfigs = new Collection({
      name: 'santander_configs',
      type: 'base',
      listRule: "@request.auth.id != ''",
      viewRule: "@request.auth.id != ''",
      createRule: "@request.auth.id != ''",
      updateRule: "@request.auth.id != ''",
      deleteRule: "@request.auth.id != ''",
      fields: [
        { name: 'name', type: 'text', required: true },
        {
          name: 'environment',
          type: 'select',
          required: true,
          values: ['sandbox', 'production'],
          maxSelect: 1,
        },
        { name: 'client_id', type: 'text' }, // initially blank until admin configures
        { name: 'beneficiary_code', type: 'text' }, // código do convênio (initially blank)
        { name: 'is_active', type: 'bool' },
        { name: 'token_cached', type: 'text' }, // sanitized representation if cached
        { name: 'token_expires_at', type: 'text' }, // ISO date string of token expiration
        {
          name: 'last_connection_status',
          type: 'select',
          values: ['success', 'error', 'pending', 'never_tested'],
          maxSelect: 1,
        },
        { name: 'last_connection_at', type: 'text' },
        { name: 'last_connection_message', type: 'text' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      indexes: ['CREATE INDEX idx_santander_configs_env ON santander_configs (environment)'],
    })
    app.save(santanderConfigs)

    // 3. Collection integration_logs (Technical operation logs, strictly sanitized, no secrets, tokens or private certs)
    const integrationLogs = new Collection({
      name: 'integration_logs',
      type: 'base',
      listRule: "@request.auth.id != ''",
      viewRule: "@request.auth.id != ''",
      createRule: "@request.auth.id != ''",
      updateRule: null, // Immutable logs: no direct update
      deleteRule: "@request.auth.id != ''", // Admin can purge if needed
      fields: [
        { name: 'service', type: 'text', required: true }, // 'santander', 'sic', 'maestro'
        { name: 'operation', type: 'text', required: true }, // 'test_connection', 'request_token', 'consult_bill', etc.
        { name: 'environment', type: 'text', required: true }, // 'sandbox'
        {
          name: 'status',
          type: 'select',
          required: true,
          values: ['success', 'error', 'warning', 'info'],
          maxSelect: 1,
        },
        { name: 'http_status', type: 'number' },
        { name: 'duration_ms', type: 'number' },
        { name: 'summary', type: 'text', required: true },
        { name: 'details', type: 'json' }, // sanitized payload / response summary
        { name: 'error_message', type: 'text' },
        { name: 'user_email', type: 'text' },
        { name: 'created', type: 'autodate', onCreate: true, onUpdate: false },
        { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
      ],
      indexes: [
        'CREATE INDEX idx_logs_service ON integration_logs (service)',
        'CREATE INDEX idx_logs_created ON integration_logs (created DESC)',
        'CREATE INDEX idx_logs_status ON integration_logs (status)',
      ],
    })
    app.save(integrationLogs)

    // 4. Seed initial default Santander config record (Sandbox)
    const defaultConf = new Record(santanderConfigs)
    defaultConf.set('name', 'Santander Sandbox Padrão')
    defaultConf.set('environment', 'sandbox')
    defaultConf.set('client_id', '') // To be populated by admin
    defaultConf.set('beneficiary_code', '') // To be populated by admin
    defaultConf.set('is_active', true)
    defaultConf.set('last_connection_status', 'never_tested')
    defaultConf.set('last_connection_message', 'Nenhum teste de conexão realizado ainda.')
    app.save(defaultConf)

    // 5. Seed an initial informative log
    const initLog = new Record(integrationLogs)
    initLog.set('service', 'santander')
    initLog.set('operation', 'system_init')
    initLog.set('environment', 'sandbox')
    initLog.set('status', 'info')
    initLog.set('summary', 'Sistema MHMIXX CONNECT v0.0.1 inicializado no ambiente Sandbox')
    initLog.set(
      'details',
      JSON.stringify({
        version: '0.0.1',
        note: 'Ambiente de produção bloqueado por política de segurança.',
        mTLS_spike: 'Rotas de backend prontas para teste mTLS com certificados Santander Sandbox.',
      }),
    )
    initLog.set('user_email', 'sistema@mhmixx.internal')
    app.save(initLog)
  },
  (app) => {
    try {
      const defaultConf = app.findFirstRecordByFilter(
        'santander_configs',
        "name = 'Santander Sandbox Padrão'",
      )
      app.delete(defaultConf)
    } catch (_) {}
    try {
      const logs = app.findCollectionByNameOrId('integration_logs')
      app.delete(logs)
    } catch (_) {}
    try {
      const configs = app.findCollectionByNameOrId('santander_configs')
      app.delete(configs)
    } catch (_) {}
  },
)
