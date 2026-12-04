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
