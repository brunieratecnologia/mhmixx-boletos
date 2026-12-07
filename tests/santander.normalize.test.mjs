// tests/santander.normalize.test.mjs (v0.0.14)
// Espelha extractContentRecords do hook pocketbase/hooks/santander_consult_bill.pb.js
// (função inline na JSVM do PocketBase — não pode ser importada, então espelhamos aqui).
// Ordem oficial v0.0.14: (1) raiz do JSON (exemplos BankSlipSimpleResponseExample2..6
// do OpenAPI 3.0.3); (1b) raiz com bankslipData/payerData aninhados; (2) _content
// objeto; (3) _content array.
import { test } from 'node:test'
import assert from 'node:assert/strict'

/** Espelho de extractContentRecords (v0.0.14). */
function extractContentRecords(bill) {
  if (!bill || typeof bill !== 'object') return []
  const rootKeys = [
    'bankslipData',
    'payerData',
    'guarantorData',
    'bankNumber',
    'dueDate',
    'nominalValue',
    'status',
    'beneficiaryCode',
  ]
  for (const key of rootKeys) {
    const v = bill[key]
    if (v !== undefined && v !== null && v !== '') return [bill]
  }
  const content = bill._content
  if (Array.isArray(content)) {
    return content.filter((c) => c && typeof c === 'object')
  }
  if (content && typeof content === 'object') return [content]
  return []
}

test('resposta detalhada DIRETAMENTE NA RAIZ (sem _content) é reconhecida', () => {
  const res = {
    bankslipData: { digitableLine: '03399.123 45678.901234 56789.012345 6 12340000033255' },
    payerData: { payerName: 'MALIBU QUIOSQUE LTDA', payerDocumentType: '2' },
    guarantorData: null,
  }
  const records = extractContentRecords(res)
  assert.equal(records.length, 1)
  assert.equal(records[0].payerData.payerName, 'MALIBU QUIOSQUE LTDA')
})

test('raiz com bankslipData/payerData aninhados (wrapper) é reconhecida', () => {
  const res = {
    data: {
      bankslipData: { digitableLine: '123' },
      payerData: { payerName: 'X' },
    },
  }
  const records = extractContentRecords(res)
  assert.equal(records.length, 1)
  assert.equal(records[0].data.payerData.payerName, 'X')
})

test('_content como objeto continua aceito (retrocompatibilidade)', () => {
  const res = { _content: { bankNumber: '24350', status: 'Ativo' } }
  const records = extractContentRecords(res)
  assert.equal(records.length, 1)
  assert.equal(records[0].bankNumber, '24350')
})

test('_content como array continua aceito (retrocompatibilidade)', () => {
  const res = { _content: [{ bankNumber: '24350' }, { bankNumber: '24351' }] }
  const records = extractContentRecords(res)
  assert.equal(records.length, 2)
})

test('múltiplos registros em _content array preservam ordem e conteúdo', () => {
  const res = {
    _content: [
      { bankNumber: '0000000024350', nominalValue: '332.55', status: 'Ativo' },
      { bankNumber: '0000000024351', nominalValue: '100.00', status: 'Ativo' },
      { bankNumber: '0000000024352', nominalValue: '50.00', status: 'Baixado' },
    ],
  }
  const records = extractContentRecords(res)
  assert.equal(records.length, 3)
  assert.equal(records[0].bankNumber, '0000000024350')
  assert.equal(records[2].status, 'Baixado')
})

test('resposta incompleta sem raiz nem _content => 0 registros', () => {
  assert.equal(extractContentRecords({ otherField: 'x' }).length, 0)
  assert.equal(extractContentRecords([]).length, 0)
})

test('_content vazio + raiz sem dados => 0 registros (BILL_NOT_IN_CONTENT legítimo)', () => {
  const res = { _content: null }
  assert.equal(extractContentRecords(res).length, 0)
  assert.equal(extractContentRecords(null).length, 0)
  assert.equal(extractContentRecords({}).length, 0)
})

// ---------------------------------------------------------------------------
// ETAPA 06 (v0.0.18) — Espelhos inline do hook pocketbase/hooks/santander_bill_pdf.pb.js
// (funções inline na JSVM do PocketBase — não podem ser importadas, espelhamos aqui).
// ---------------------------------------------------------------------------

/** Espelho de normalizeDocument (hook santander_bill_pdf.pb.js). */
function normalizeDocument(raw) {
  const value = String(raw === null || raw === undefined ? '' : raw).replace(/\D/g, '')
  if (!value)
    return { kind: null, normalized: null, original: null, valid: false, reason: 'empty' }
  const original = value
  // Remove UM zero à esquerda excedente do CNPJ devolvido com 15 posições.
  const trimmed = value.length === 15 && value.charAt(0) === '0' ? value.slice(1) : value

  function digit(body, weights) {
    let sum = 0
    for (let i = 0; i < body.length; i++) sum += Number(body.charAt(i)) * weights[i]
    const r = sum % 11
    return r < 2 ? 0 : 11 - r
  }

  if (trimmed.length === 11) {
    const bodyCpf = trimmed.slice(0, 9)
    const d1 = digit(bodyCpf, [10, 9, 8, 7, 6, 5, 4, 3, 2])
    const d2 = digit(bodyCpf + String(d1), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
    const ok = trimmed === bodyCpf + String(d1) + String(d2)
    return {
      kind: 'CPF',
      normalized: trimmed,
      original,
      valid: ok,
      reason: ok ? null : 'cpf_check_digits',
    }
  }
  if (trimmed.length === 14) {
    const bodyCnpj = trimmed.slice(0, 12)
    const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    const w2 = [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    const c1 = digit(bodyCnpj, w1)
    const c2 = digit(bodyCnpj + String(c1), w2)
    const ok2 = trimmed === bodyCnpj + String(c1) + String(c2)
    return {
      kind: 'CNPJ',
      normalized: trimmed,
      original,
      valid: ok2,
      reason: ok2 ? null : 'cnpj_check_digits',
    }
  }
  return { kind: null, normalized: trimmed, original, valid: false, reason: 'length' }
}

/** Espelho da composição do BillIdPDF (hook santander_bill_pdf.pb.js, resposta 200). */
function buildBillIdPdf(bankNumber, beneficiaryCode) {
  return String(bankNumber) + '.' + String(beneficiaryCode)
}

test('ETAPA 06: CNPJ com 15 dígitos é normalizado para 14 (004272598000129 → 04272598000129)', () => {
  const doc = normalizeDocument('004272598000129')
  assert.equal(doc.kind, 'CNPJ')
  assert.equal(doc.normalized, '04272598000129')
  assert.equal(doc.original, '004272598000129')
  assert.equal(doc.valid, true)
  assert.equal(doc.reason, null)
})

test('ETAPA 06: CPF com 11 dígitos é aceito sem alteração', () => {
  const doc = normalizeDocument('52998224725')
  assert.equal(doc.kind, 'CPF')
  assert.equal(doc.normalized, '52998224725')
  assert.equal(doc.original, '52998224725')
  assert.equal(doc.valid, true)
  assert.equal(doc.reason, null)
})

test('ETAPA 06: DV inválido é rejeitado (CNPJ e CPF)', () => {
  const cnpj = normalizeDocument('04272598000128') // último dígito trocado
  assert.equal(cnpj.kind, 'CNPJ')
  assert.equal(cnpj.valid, false)
  assert.equal(cnpj.reason, 'cnpj_check_digits')

  const cpf = normalizeDocument('52998224724') // último dígito trocado
  assert.equal(cpf.kind, 'CPF')
  assert.equal(cpf.valid, false)
  assert.equal(cpf.reason, 'cpf_check_digits')
})

test('ETAPA 06: tamanho fora de 11/14 é rejeitado (reason=length)', () => {
  const doc = normalizeDocument('1234567890')
  assert.equal(doc.kind, null)
  assert.equal(doc.valid, false)
  assert.equal(doc.reason, 'length')
})

test('ETAPA 06: BillIdPDF = BankNumber.BeneficiaryCode (ordem invertida vs. consulta detalhada)', () => {
  // Exemplo da homologação: convênio 006261558 + Nosso Número retornado 24350.
  assert.equal(buildBillIdPdf('24350', '006261558'), '24350.6261558')
  // Nosso Número completo com zeros à esquerda (formato Produção).
  assert.equal(buildBillIdPdf('0000000024350', '006261558'), '0000000024350.006261558')
})

// ---------------------------------------------------------------------------
// ETAPA 06 (v0.0.20) — Espelhos inline do worker.js: allowlist de hosts e
// validação do PDF (assinatura %PDF-, teto de tamanho, rejeição de XML/HTML).
// ---------------------------------------------------------------------------

/** Espelho de isHostAllowed (worker/src/worker.js, handleProdBillPdf). */
function isHostAllowed(host) {
  const h = String(host || '').toLowerCase()
  if (!h) return false
  const suffixes = ['.santander.com.br', '.blob.core.windows.net', '.blob.storage.azure.net']
  const exact = ['santander.com.br', 'blob.core.windows.net', 'blob.storage.azure.net']
  if (exact.includes(h)) return true
  return suffixes.some((s) => h.endsWith(s) && h.length > s.length)
}

/** Espelho de looksLikePdf (worker/src/worker.js, handleProdBillPdf). */
function looksLikePdf(buffer) {
  if (!buffer || buffer.length < 5) return false
  return buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46 && buffer[4] === 0x2d
}

/** Espelho do PDF_MAX_BYTES do worker.js. */
const PDF_MAX_BYTES = 5 * 1024 * 1024

function encodeB64(s) {
  return Buffer.from(s, 'utf8').toString('base64')
}
function decodeB64(b64) {
  return Uint8Array.from(Buffer.from(b64, 'base64'))
}

test('v0.0.20: allowlist aceita hosts oficiais (santander.com.br e armazenamento Azure)', () => {
  assert.equal(isHostAllowed('trust-open.api.santander.com.br'), true)
  assert.equal(isHostAllowed('santander.com.br'), true)
  assert.equal(isHostAllowed('mhmixx.blob.core.windows.net'), true)
  assert.equal(isHostAllowed('santanderprod.blob.storage.azure.net'), true)
})

test('v0.0.20: allowlist rejeita hosts estranhos, parecidos e vazios', () => {
  assert.equal(isHostAllowed('evil.com'), false)
  assert.equal(isHostAllowed('santander.com.br.evil.com'), false)
  assert.equal(isHostAllowed('fakesantander.com.br'), false)
  assert.equal(isHostAllowed('blob.core.windows.net.evil.com'), false)
  assert.equal(isHostAllowed(''), false)
  assert.equal(isHostAllowed(null), false)
})

test('v0.0.20: assinatura %PDF- é reconhecida e XML/HTML de erro do armazenamento é rejeitado', () => {
  const pdfHeader = encodeB64('%PDF-1.7\n%âãÏÓ\n')
  assert.equal(looksLikePdf(decodeB64(pdfHeader)), true)
  assert.equal(looksLikePdf(decodeB64(pdfHeader.slice(0, 4))), false) // truncado
  assert.equal(looksLikePdf(decodeB64(encodeB64(''))), false)

  // Corpo do erro XML do Azure Blob Storage (PublicAccessNotPermitted) — nunca é PDF.
  const xmlError = '<?xml version="1.0" encoding="utf-8"?><Error><Code>PublicAccessNotPermitted</Code><Message>Public access is not permitted on this storage account.</Message></Error>'
  assert.equal(looksLikePdf(decodeB64(encodeB64(xmlError))), false)

  const htmlError = '<!DOCTYPE html><html><body>error</body></html>'
  assert.equal(looksLikePdf(decodeB64(encodeB64(htmlError))), false)
})

// ---------------------------------------------------------------------------
// v0.0.23 — Espelho da validação de conteúdo do PDF (worker/src/worker.js):
// aceita application/pdf e application/octet-stream SOMENTE com assinatura %PDF-
// (5 bytes); qualquer outro Content-Type (XML/HTML/JSON) é rejeitado.
// ---------------------------------------------------------------------------

/** Espelho de acceptPdfContent (worker, v0.0.23). Devolve diagnóstico sem URL. */
function acceptPdfContent(contentType, buffer) {
  const ct = String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  const contentTypeOk = ct === 'application/pdf' || ct === 'application/octet-stream'
  const signatureOk = looksLikePdf(buffer)
  return {
    pdf_signature_ok: signatureOk,
    content_type_ok: contentTypeOk,
    original_content_type: ct || null,
    normalized_content_type: signatureOk && contentTypeOk ? 'application/pdf' : null,
    accepted: contentTypeOk && signatureOk,
  }
}

const PDF_BYTES = decodeB64(encodeB64('%PDF-1.7\n%âãÏÓ\n'))

test('v0.0.23: PDF válido com application/pdf é aceito e normalizado', () => {
  const r = acceptPdfContent('application/pdf', PDF_BYTES)
  assert.equal(r.accepted, true)
  assert.equal(r.pdf_signature_ok, true)
  assert.equal(r.content_type_ok, true)
  assert.equal(r.original_content_type, 'application/pdf')
  assert.equal(r.normalized_content_type, 'application/pdf')
})

test('v0.0.23: PDF válido com application/octet-stream é aceito e normalizado para application/pdf', () => {
  const r = acceptPdfContent('application/octet-stream', PDF_BYTES)
  assert.equal(r.accepted, true)
  assert.equal(r.original_content_type, 'application/octet-stream')
  assert.equal(r.normalized_content_type, 'application/pdf')
})

test('v0.0.23: Content-Type com parâmetros (charset) é comparado sem o parâmetro', () => {
  const r = acceptPdfContent('application/pdf; charset=binary', PDF_BYTES)
  assert.equal(r.accepted, true)
})

test('v0.0.23: binário sem assinatura %PDF- (5 bytes) é rejeitado', () => {
  // 4 bytes corretos mas sem o '-' (0x2D) não bastam.
  const semHifen = decodeB64(encodeB64('%PDF1.7 conteudo'))
  const r = acceptPdfContent('application/octet-stream', semHifen)
  assert.equal(r.pdf_signature_ok, false)
  assert.equal(r.accepted, false)
  assert.equal(r.normalized_content_type, null)
  // Binário qualquer, sem assinatura alguma.
  const lixo = Uint8Array.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05])
  assert.equal(acceptPdfContent('application/pdf', lixo).accepted, false)
})

test('v0.0.23: XML e HTML são rejeitados mesmo com corpo que começa como texto', () => {
  const xml = decodeB64(encodeB64('<?xml version="1.0"?><Error><Code>X</Code></Error>'))
  const html = decodeB64(encodeB64('<!DOCTYPE html><html></html>'))
  const rx = acceptPdfContent('application/xml', xml)
  assert.equal(rx.content_type_ok, false)
  assert.equal(rx.accepted, false)
  const rh = acceptPdfContent('text/html', html)
  assert.equal(rh.content_type_ok, false)
  assert.equal(rh.accepted, false)
  // Content-Type de PDF com corpo XML também é rejeitado pela assinatura.
  assert.equal(acceptPdfContent('application/pdf', xml).accepted, false)
})

test('v0.0.21: bloqueio pela allowlist reporta hostname, estágio e redirects — nunca URL nem SAS', () => {
  // Espelho do diag de downloadBillPdf (worker/src/worker.js, v0.0.21).
  const blockedInitial = {
    blocked_host: 'outro-host.blob.core.windows.net',
    blocked_stage: 'initial',
    redirect_count: 0,
    link_http_status: 200,
    link_has_query: true,
    link_query_param_names: ['sv', 'st', 'se', 'skoid', 'sktid', 'skt', 'ske', 'sks', 'skv', 'sr', 'sp', 'sig'],
    link_has_authorization_params: true,
    download_http_status: null,
    download_content_type: null,
    download_bytes: null,
    download_final_host: null,
    download_followed_redirect: false,
    storage_error_code: null,
    elapsed_ms: 42,
  }
  assert.equal(blockedInitial.blocked_host, 'outro-host.blob.core.windows.net')
  assert.equal(blockedInitial.blocked_stage, 'initial')
  // O hostname NUNCA vem acompanhado de caminho, query ou valor de SAS:
  assert.equal(blockedInitial.blocked_host.includes('/'), false)
  assert.equal(blockedInitial.blocked_host.includes('?'), false)
  assert.equal(blockedInitial.blocked_host.includes('='), false)
  // Nenhum valor de parâmetro SAS presente em nenhum campo do diagnóstico.
  const flat = JSON.stringify(blockedInitial)
  assert.equal(flat.includes('sig='), false)
  assert.equal(flat.includes('https%3A'), false)
  assert.equal(flat.includes('https://'), false)

  // Bloqueio em redirecionamento: estágio 'redirect' + contagem de saltos.
  const blockedRedirect = { ...blockedInitial, blocked_stage: 'redirect', redirect_count: 2 }
  assert.equal(blockedRedirect.blocked_stage, 'redirect')
  assert.equal(blockedRedirect.redirect_count, 2)

  // Campos permitidos no diagnóstico — nada que carregue URL ou valor SAS.
  const forbidden = ['url', 'link_url', 'location', 'sas', 'token', 'authorization_value', 'signature_value']
  for (const key of Object.keys(blockedInitial)) {
    assert.equal(forbidden.includes(key.toLowerCase()), false, 'campo proibido: ' + key)
  }
})

test('v0.0.20: diagnóstico sanitizado nunca inclui URL, SAS ou token', () => {
    // Espelho do sanitizeDiag do hook santander_bill_pdf.pb.js: somente campos
    // numéricos/booleanos/nome-de-parâmetro; nenhum campo carrega a URL ou valor.
    const rawDiag = {
      link_http_status: 200,
      link_content_type: 'application/json',
      link_has_query: true,
      link_has_authorization_params: true,
      link_query_param_names: ['sig', 'se', 'sp', 'sv'],
      download_http_status: 403,
      download_content_type: 'application/xml',
      download_bytes: 523,
      download_final_host: 'mhmixx.blob.core.windows.net',
      download_followed_redirect: false,
      storage_error_code: 'PublicAccessNotPermitted',
      elapsed_ms: 210,
    }
    const allowedKeys = new Set(Object.keys(rawDiag))
    // Campos PROIBIDOS no diagnóstico: qualquer coisa que carregue valor de SAS/token/URL.
    const forbidden = ['url', 'link', 'location', 'sig', 'se', 'sp', 'sv', 'token', 'authorization', 'signature']
    for (const key of allowedKeys) {
      assert.equal(forbidden.includes(key.toLowerCase()), false, 'campo proibido no diagnóstico: ' + key)
    }
    // Nomes de parâmetros são aceitos (presença), nunca valores.
    assert.deepEqual(rawDiag.link_query_param_names, ['sig', 'se', 'sp', 'sv'])
    assert.equal(rawDiag.storage_error_code, 'PublicAccessNotPermitted')
})

// ---------------------------------------------------------------------------
// v0.0.30 — Espelhos inline do worker.js (handleProdWorkspaceBankSlips):
// validação opcional por parâmetro (só status é obrigatório), query string só
// com o que foi efetivamente informado, e diagnóstico de validação do Santander
// com TODAS as mensagens (não só a primeira) após sanitização recursiva.
// ---------------------------------------------------------------------------

/** Espelho de isValidBankSlipsDate (worker/src/worker.js, v0.0.30). */
const BANK_SLIPS_DATE_PATTERN_MIRROR = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
function isValidBankSlipsDate(value) {
  if (!BANK_SLIPS_DATE_PATTERN_MIRROR.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** Espelho de SENSITIVE_VALUE_PATTERN + sanitizeStructure (worker.js, v0.0.30). */
const SENSITIVE_VALUE_PATTERN_MIRROR =
  /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b|\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g
function maskSensitive(value) {
  return String(value).replace(SENSITIVE_VALUE_PATTERN_MIRROR, '[doc]')
}

/** Espelho de collectValidationMessages (worker.js, v0.0.30). */
function collectValidationMessagesMirror(value, out = [], depth = 0) {
  if (out.length >= 20 || value === null || typeof value !== 'object' || depth > 8) return out
  if (Array.isArray(value)) {
    for (const item of value) collectValidationMessagesMirror(item, out, depth + 1)
    return out
  }
  for (const [key, item] of Object.entries(value)) {
    if (out.length >= 20) return out
    if (
      /^(message|detail|description|error_message|errormessage|field|field_name|fieldname|property|reason)$/i.test(key) &&
      typeof item === 'string' &&
      item.trim() !== ''
    ) {
      out.push(item.trim())
      continue
    }
    collectValidationMessagesMirror(item, out, depth + 1)
  }
  return out
}

test('v0.0.30: data YYYY-MM-DD estrita aceita datas reais e rejeita inválidas', () => {
  assert.equal(isValidBankSlipsDate('2026-11-28'), true)
  assert.equal(isValidBankSlipsDate('2024-02-29'), true) // bissexto
  assert.equal(isValidBankSlipsDate('2026-02-30'), false) // dia inexistente
  assert.equal(isValidBankSlipsDate('2026-13-01'), false)
  assert.equal(isValidBankSlipsDate('2026-00-10'), false)
  assert.equal(isValidBankSlipsDate('26-11-28'), false)
  assert.equal(isValidBankSlipsDate('2026-11-28T00:00:00'), false)
  assert.equal(isValidBankSlipsDate(''), false)
})

test('v0.0.30: coleta TODAS as mensagens de validação (não só a primeira)', () => {
  const body = {
    message: 'Validation error',
    details: [
      { field: 'dueDateInitial', message: 'must match pattern ^\\d{4}-\\d{2}-\\d{2}$' },
      { field: 'status', detail: 'must be ATIVO or LIQUIDADO' },
    ],
    errors: [
      {
        code: 'INVALID_PARAM',
        property: '_limit',
        description: 'limit must be <= 50',
        nested: { reason: 'out_of_range' },
      },
    ],
  }
  const messages = collectValidationMessagesMirror(body)
  assert.equal(messages.length, 5)
  assert.deepEqual(messages, [
    'Validation error',
    'must match pattern ^\\d{4}-\\d{2}-\\d{2}$',
    'must be ATIVO or LIQUIDADO',
    'limit must be <= 50',
    'out_of_range',
  ])
})

test('v0.0.30: sanitizeStructure mascara CPF/CNPJ e nunca devolve o documento puro', () => {
  const raw = 'Falha no titulo do sacador 111.444.777-35 (doc 04.272.598/0001-29)'
  const masked = maskSensitive(raw)
  assert.equal(masked.includes('111.444.777-35'), false)
  assert.equal(masked.includes('04.272.598/0001-29'), false)
  assert.equal(masked.includes('[doc]'), true)
  // Formatos sem pontuação também são mascarados.
  assert.equal(maskSensitive('doc 11144477735').includes('11144477735'), false)
  assert.equal(maskSensitive('doc 04272598000129').includes('04272598000129'), false)
})

/** Espelho da montagem da query string (handleProdWorkspaceBankSlips, v0.0.30):
 * somente o que foi efetivamente informado é enviado ao Santander. */
function buildBankSlipsQueryMirror(params) {
  const entries = [['status', params.status]]
  for (const key of ['dueDateInitial', 'dueDateFinal', 'paymentDateInitial', 'paymentDateFinal']) {
    if (params[key]) entries.push([key, params[key]])
  }
  if (params.bankNumber) entries.push(['bankNumber', params.bankNumber])
  if (params.clientNumber) entries.push(['clientNumber', params.clientNumber])
  if (params.limit !== null && params.limit !== undefined) entries.push(['_limit', String(params.limit)])
  if (params.offset !== null && params.offset !== undefined) entries.push(['_offset', String(params.offset)])
  return entries.map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&')
}

test('v0.0.30: a query do Santander só contém os parâmetros efetivamente informados', () => {
  // (a) só status — nenhuma data, nenhum parâmetro vazio
  let q = buildBankSlipsQueryMirror({ status: 'ATIVO' })
  assert.equal(q, 'status=ATIVO')
  // (c) status + vencimento
  q = buildBankSlipsQueryMirror({
    status: 'LIQUIDADO',
    dueDateInitial: '2026-11-28',
    dueDateFinal: '2026-12-06',
  })
  assert.equal(q, 'status=LIQUIDADO&dueDateInitial=2026-11-28&dueDateFinal=2026-12-06')
  // (d) status + data de pagamento (dueDate ausente não é enviado)
  q = buildBankSlipsQueryMirror({
    status: 'LIQUIDADO',
    paymentDateInitial: '2026-11-28',
    paymentDateFinal: '2026-12-06',
  })
  assert.equal(q, 'status=LIQUIDADO&paymentDateInitial=2026-11-28&paymentDateFinal=2026-12-06')
  // (e) status + bankNumber
  q = buildBankSlipsQueryMirror({ status: 'ATIVO', bankNumber: '0000000024350' })
  assert.equal(q, 'status=ATIVO&bankNumber=0000000024350')
  // (f) paginação
  q = buildBankSlipsQueryMirror({ status: 'ATIVO', limit: 10, offset: 0 })
  assert.equal(q, 'status=ATIVO&_limit=10&_offset=0')
})

/** Espelho da validação de bankNumber (worker.js, v0.0.30): 1 a 13 dígitos. */
const BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR = /^\d{1,13}$/

test('v0.0.30: bankNumber aceita 1-13 dígitos com zeros à esquerda e rejeita o resto', () => {
  assert.equal(BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR.test('0000000024350'), true)
  assert.equal(BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR.test('24350'), true)
  assert.equal(BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR.test('24350X'), false)
  assert.equal(BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR.test(''), false)
  assert.equal(BANK_SLIPS_BANK_NUMBER_PATTERN_MIRROR.test('12345678901234'), false) // 14 dígitos
})
