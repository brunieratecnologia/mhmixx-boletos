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
