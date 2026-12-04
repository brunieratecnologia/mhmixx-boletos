/**
 * Testes de normalização da resposta do Santander (v0.0.13).
 * Executa com `node tests/santander.normalize.test.mjs` — roda contra o
 * MESMO algoritmo de extração usado pelo Worker e pelo backend Skip (cópia
 * fiel mantida em ambos; este teste serve de verificação da lógica).
 *
 * Cenários do OpenAPI (PageableBankSlip):
 * - _content como OBJETO (exemplos oficiais: BankSlipSimpleResponseExample1..8)
 * - _content como ARRAY de BankSlipSimpleResponse (schema oficial)
 * - _content como array VAZIO (boleto não localizado)
 * - resposta incompleta (sem _content, campos null)
 * - bill_id composto: beneficiaryCode.bankNumber
 */
import assert from 'node:assert/strict'

/**
 * Extrai a lista de registros de uma resposta GET /bills do Santander.
 * Interpreta _content como array (schema) OU objeto (exemplos oficiais),
 * além de respostas já no formato de objeto direto.
 */
function extractContentRecords(bill) {
  if (!bill || typeof bill !== 'object') return []
  const content = bill._content
  if (Array.isArray(content)) return content.filter((c) => c && typeof c === 'object')
  if (content && typeof content === 'object') return [content]
  return []
}

/** Compõe o bill_id oficial: beneficiaryCode.bankNumber (parâmetro BillId). */
function composeBillId(beneficiaryCode, bankNumber) {
  return String(beneficiaryCode).trim() + '.' + String(bankNumber).trim()
}

/** Nosso Número oficial: string de 1 a 13 dígitos, com zeros à esquerda e DV
 * preservados quando fornecidos (nunca convertido p/ inteiro). Aceita o número
 * completo com o separador de apresentação "-" (removido) OU sem ele — mas
 * "000000002533-0" envia "0000000025330" (DV mantido, separador não é DV). */
function normalizeBankNumber(raw) {
  let value = String(raw ?? '').trim()
  value = value.replace(/-/g, '') // remove apenas o separador de apresentação "-"
  value = value.replace(/\s+/g, '')
  if (!/^\d{1,13}$/.test(value)) return null
  return value
}

const cases = []

function test(name, fn) {
  cases.push([name, fn])
}

// --- _content como objeto (exemplos oficiais do OpenAPI) ---
test('_content como objeto (exemplo oficial) é interpretado como 1 registro', () => {
  const res = {
    _pageable: { _limit: 50, _offset: 0, _pageElements: 0, _totalPages: 1, _totalElements: 0 },
    _content: {
      returnCode: '000 - Consulta realizada com sucesso',
      documentNumber: '87626170000164',
      beneficiaryCode: '1234567',
      bankNumber: '123',
      clientNumber: '123456',
      dueDate: '2023-03-01',
      nominalValue: '30.00',
      issueDate: '2023-03-01',
      participantCode: '123456',
      status: 'Liquidado',
      statusComplement: '',
      interestValue: '10.00',
      discountValue: '10.00',
      deductionValue: '10.00',
      paidValue: '10.00',
    },
  }
  const records = extractContentRecords(res)
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'Liquidado')
  assert.equal(records[0].nominalValue, '30.00')
})

// --- _content como array (schema oficial) ---
test('_content como array (schema) retorna todos os registros', () => {
  const res = {
    _pageable: { _totalElements: 2 },
    _content: [
      { bankNumber: '24350', status: 'ATIVO', nominalValue: '332.55' },
      { bankNumber: '24406', status: 'ATIVO', nominalValue: '345.00' },
    ],
  }
  const records = extractContentRecords(res)
  assert.equal(records.length, 2)
  assert.equal(records[0].bankNumber, '24350')
  assert.equal(records[1].bankNumber, '24406')
})

// --- _content como array vazio ---
test('_content array vazio = nenhum registro (não interpretar como boleto localizado)', () => {
  const res = { _pageable: { _totalElements: 0 }, _content: [] }
  const records = extractContentRecords(res)
  assert.equal(records.length, 0)
})

// --- resposta incompleta / sem _content ---
test('resposta incompleta (sem _content ou não-objeto) = nenhum registro', () => {
  assert.deepEqual(extractContentRecords({ _pageable: { _totalPages: 1 } }), [])
  assert.deepEqual(extractContentRecords({}), [])
  assert.deepEqual(extractContentRecords(null), [])
  assert.deepEqual(extractContentRecords('erro'), [])
})

// --- múltiplos registros ---
test('resposta com mais de um registro é detectável', () => {
  const records = extractContentRecords({
    _content: [{ bankNumber: '1' }, { bankNumber: '2' }],
  })
  assert.equal(records.length, 2)
})

// --- bill_id (parâmetro BillId do YAML) ---
test('bill_id composto como beneficiaryCode.bankNumber', () => {
  assert.equal(composeBillId('006261558', '0000000024350'), '006261558.0000000024350')
  assert.equal(composeBillId(' 6261558 ', '24350'), '6261558.24350')
})

// --- Nosso Número: 1 a 13 dígitos, zeros à esquerda preservados ---
test('Nosso Número 0000000024350 é aceito sem alteração', () => {
  assert.equal(normalizeBankNumber('0000000024350'), '0000000024350')
})

test('Nosso Número com separador "-" mantém o DV e remove só o separador', () => {
  assert.equal(normalizeBankNumber('000000002533-0'), '0000000025330')
  assert.equal(normalizeBankNumber('24350-1'), '243501')
  // O MESMO número sem separador chega idêntico ao Santander:
  assert.equal(normalizeBankNumber('0000000025330'), '0000000025330')
})

test('Nosso Número 1 dígito e 13 dígitos são aceitos', () => {
  assert.equal(normalizeBankNumber('1'), '1')
  assert.equal(normalizeBankNumber('1234567890123'), '1234567890123')
})

test('Nosso Número com 14+ dígitos ou não numérico é rejeitado', () => {
  assert.equal(normalizeBankNumber('12345678901234'), null)
  assert.equal(normalizeBankNumber('abc'), null)
  assert.equal(normalizeBankNumber(''), null)
  assert.equal(normalizeBankNumber('12 45-6'), null)
})

// --- resumo executável ---
let failed = 0
for (const [name, fn] of cases) {
  try {
    fn()
    console.log('  ok  ' + name)
  } catch (err) {
    failed++
    console.error('FALHOU ' + name)
    console.error('  ' + (err && err.message ? String(err.message).split('\n')[0] : err))
  }
}
console.log(
  failed === 0
    ? `\n${cases.length} testes passaram.`
    : `\n${failed}/${cases.length} testes falharam.`,
)
process.exit(failed === 0 ? 0 : 1)
