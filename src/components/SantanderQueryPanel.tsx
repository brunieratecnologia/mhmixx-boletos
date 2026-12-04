// src/components/SantanderQueryPanel.tsx (v0.0.14)
// Tela ÚNICA de consulta de boletos Santander: convênio preenchido automaticamente,
// um campo de Nosso Número e UM único botão "Consultar Boleto Completo".
// Fluxo ao consultar (Bill ID nunca é digitado; tipoConsulta nunca é escolhido):
//   1) executa a consulta SIMPLES homologada (GET /bills);
//   2) recupera beneficiaryCode e bankNumber RETORNADOS pelo Santander;
//   3) compõe internamente o Bill ID oficial (beneficiaryCode.bankNumber);
//   4) executa a consulta DETALHADA (GET /bills/{bill_id}?tipoConsulta=bankslip);
//   5) combina os dados das duas consultas em um único painel.
// Se a consulta detalhada falhar, os dados válidos da consulta simples são
// PRESERVADOS em tela, com aviso de que os complementares não foram recuperados.
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Search, Loader2, AlertTriangle, Copy, Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import {
  consultSantanderBill,
  consultSantanderBillDetail,
  BillConsultResponse,
  BillDetailResponse,
  SantanderEnvironment,
} from '@/services/santander'
import { toast } from 'sonner'

/**
 * Nosso Número oficial: 1 a 13 dígitos, com ou sem separador antes do dígito
 * verificador ("000000002533-0" → "0000000025330"). Zeros à esquerda preservados;
 * NUNCA convertido para inteiro. É o valor efetivamente enviado ao Santander.
 */
function normalizeSentBankNumber(raw: string): string {
  return String(raw || '')
    .trim()
    .split('-')[0]
    .replace(/\s+/g, '')
}

const querySchema = z.object({
  bank_number: z.string().min(1, 'Informe o Nosso Número (bankNumber) do boleto'),
})

type QueryFormValues = z.infer<typeof querySchema>

/** Resultado combinado das duas consultas (simples + detalhada). */
interface FullConsultResult {
  beneficiary: string
  bank_number_sent: string
  bill_id: string
  simple: BillConsultResponse
  detail: BillDetailResponse | null
  detail_failed: boolean
}

interface SantanderQueryPanelProps {
  environment: SantanderEnvironment
  envLabel: string
  beneficiaryCode: string
}

export default function SantanderQueryPanel({
  environment,
  envLabel,
  beneficiaryCode,
}: SantanderQueryPanelProps) {
  const [consulting, setConsulting] = useState(false)
  const [result, setResult] = useState<FullConsultResult | null>(null)
  const [copiedJson, setCopiedJson] = useState(false)

  const form = useForm<QueryFormValues>({
    resolver: zodResolver(querySchema),
    mode: 'onTouched',
    defaultValues: { bank_number: '' },
  })

  async function onConsultFullBill(values: QueryFormValues) {
    setConsulting(true)
    setResult(null)
    try {
      // (1) Consulta SIMPLES já homologada.
      const simple = await consultSantanderBill({
        bank_number: values.bank_number,
        beneficiary_code: beneficiaryCode || undefined,
        environment,
      })

      if (!simple.success || !simple.bill) {
        setResult({
          beneficiary: beneficiaryCode,
          bank_number_sent:
            simple.query?.bank_number_sent || normalizeSentBankNumber(values.bank_number),
          bill_id: '',
          simple,
          detail: null,
          detail_failed: false,
        })
        toast.error(simple.message || 'Consulta simples sem dados do título.')
        return
      }

      // (2) beneficiaryCode e bankNumber RETORNADOS pelo Santander.
      const retBeneficiary = (simple.bill.beneficiary_code || beneficiaryCode || '').trim()
      const retBankNumber = (
        simple.bill.bank_number ||
        simple.query?.bank_number_sent ||
        normalizeSentBankNumber(values.bank_number)
      ).trim()
      // (3) Bill ID oficial: beneficiaryCode.bankNumber.
      const billId = simple.bill.bill_id || `${retBeneficiary}.${retBankNumber}`

      // (4) Consulta DETALHADA (tipoConsulta=bankslip) — falha não derruba a tela.
      let detail: BillDetailResponse | null = null
      let detail_failed = false
      try {
        detail = await consultSantanderBillDetail({
          bank_number: retBankNumber,
          beneficiary_code: retBeneficiary,
          environment,
          tipo_consulta: 'bankslip',
        })
        detail_failed = !detail.success
      } catch {
        detail = null
        detail_failed = true
      }

      // (5) Combina as duas respostas.
      setResult({
        beneficiary: retBeneficiary,
        bank_number_sent: retBankNumber,
        bill_id: billId,
        simple,
        detail,
        detail_failed,
      })

      if (detail_failed) {
        toast.warning(
          'Dados básicos obtidos; os complementares (pagador, linha digitável) não foram recuperados.',
        )
      } else {
        toast.success('Boleto completo consultado no Santander ' + envLabel + '!')
      }
    } catch {
      toast.error('Erro na chamada da consulta de boleto.')
    } finally {
      setConsulting(false)
    }
  }

  function copyResultToClipboard() {
    if (!result) return
    const text = JSON.stringify(result, null, 2)
    navigator.clipboard.writeText(text).then(() => {
      setCopiedJson(true)
      toast.info('JSON copiado para a área de transferência.')
      setTimeout(() => setCopiedJson(false), 2000)
    })
  }

  const simpleBill = result?.simple.success ? result.simple.bill : null
  const detailBill = result?.detail?.success ? result.detail.bill : null
  const detailMsg = result?.detail && !result.detail.success ? result.detail.message : null
  const simpleFailed = Boolean(result && (!result.simple.success || !result.simple.bill))

  const situacao = simpleBill?.status
    ? simpleBill.status_complement
      ? `${simpleBill.status} — ${simpleBill.status_complement}`
      : simpleBill.status
    : detailBill?.status
      ? detailBill.status_complement
        ? `${detailBill.status} — ${detailBill.status_complement}`
        : detailBill.status
      : null

  const payerDoc = detailBill?.payer?.document_number
    ? `${detailBill.payer.document_type || 'Documento'}: ${detailBill.payer.document_number}`
    : null

  return (
    <Card className="bg-[#121217] border-zinc-800 shadow-lg">
      <CardHeader>
        <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
          <Search className="h-4 w-4 text-orange-500" aria-hidden="true" />
          Consulta Completa de Boleto ({envLabel})
        </CardTitle>
        <CardDescription className="text-xs text-zinc-400">
          Executa automaticamente a consulta simples (
          <span className="font-mono text-zinc-300">GET /bills</span>) e a detalhada (
          <span className="font-mono text-zinc-300">GET /bills/&#123;billId&#125;</span> com{' '}
          <span className="font-mono text-zinc-300">tipoConsulta=bankslip</span>), compondo o Bill
          ID internamente como{' '}
          <span className="font-mono text-zinc-300">beneficiaryCode.bankNumber</span>.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <Form {...form}>
          <form
            noValidate
            onSubmit={form.handleSubmit(onConsultFullBill)}
            className="space-y-4 max-w-xl"
          >
            {/* Convênio preenchido automaticamente a partir das configurações do ambiente. */}
            <div
              className="p-2.5 rounded bg-zinc-900/60 border border-zinc-800 text-xs flex items-center justify-between gap-2"
              role="note"
            >
              <span className="text-zinc-400">Código do convênio (beneficiaryCode)</span>
              <span className="font-mono text-zinc-200">
                {beneficiaryCode || 'não configurado'}
              </span>
            </div>

            <FormField
              control={form.control}
              name="bank_number"
              render={({ field }) => (
                <FormItem>
                  <FormLabel className="text-xs text-zinc-300">
                    Nosso Número completo (bankNumber){' '}
                    <span className="text-orange-500" aria-hidden="true">
                      *
                    </span>
                  </FormLabel>
                  <FormDescription className="text-[11px] text-zinc-400">
                    Número completo com zeros à esquerda (1 a 13 dígitos, com ou sem dígito
                    verificador — ex.: 0000000024350 ou 000000002533-0 → envia 0000000025330).
                  </FormDescription>
                  <FormControl>
                    <Input
                      placeholder="ex: 0000000024350"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      className="bg-[#181820] border-zinc-700/80 font-mono text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                      required
                      {...field}
                    />
                  </FormControl>
                  <FormMessage className="text-xs text-red-400" />
                </FormItem>
              )}
            />

            {/* ÚNICO botão: executa simples + detalhada e apresenta o combinado. */}
            <Button
              type="submit"
              disabled={consulting}
              className="bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-5 gap-2 shadow-[0_0_15px_rgba(234,88,12,0.3)]"
            >
              {consulting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Consultando boleto completo...
                </>
              ) : (
                <>
                  <Search className="h-3.5 w-3.5" aria-hidden="true" />
                  Consultar Boleto Completo
                </>
              )}
            </Button>
          </form>
        </Form>

        {/* Resultado combinado */}
        {result && (
          <div className="mt-6 pt-4 border-t border-zinc-800 space-y-3" aria-live="polite">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <Badge
                  variant="outline"
                  className={`text-[10px] font-mono ${
                    simpleFailed
                      ? 'border-amber-600 text-amber-400 bg-amber-950/20'
                      : result.detail_failed
                        ? 'border-amber-600 text-amber-400 bg-amber-950/20'
                        : 'border-emerald-600 text-emerald-400 bg-emerald-950/20'
                  }`}
                >
                  {simpleFailed
                    ? result.simple.error_code || 'Erro na consulta'
                    : result.detail_failed
                      ? 'Parcial — dados complementares indisponíveis'
                      : 'HTTP 200 — consulta completa concluída'}
                </Badge>
                <span className="text-[11px] text-zinc-500 font-mono">
                  Número enviado ao Santander: {result.bank_number_sent}
                </span>
                {result.bill_id && (
                  <span className="text-[11px] text-zinc-500 font-mono">
                    Bill ID: {result.bill_id}
                  </span>
                )}
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={copyResultToClipboard}
                className="border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs h-8 gap-1.5"
              >
                {copiedJson ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                    <span>Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copiar JSON</span>
                  </>
                )}
              </Button>
            </div>

            {simpleFailed ? (
              /* Consulta simples falhou: nada a combinar, mostra o motivo + diagnóstico. */
              <div className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  {result.simple.message ||
                    'Não foi possível obter os dados do boleto para o Nosso Número informado.'}
                </span>
              </div>
            ) : (
              <>
                {/* Dados combinados: prioriza a consulta detalhada e cai para a
                    simples quando o campo complementar não veio. */}
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 p-3 rounded-lg bg-[#0d0d12] border border-zinc-800 text-xs">
                  <BillField label="Nome do pagador" value={detailBill?.payer?.name ?? null} />
                  <BillField label="CPF/CNPJ do pagador" value={payerDoc} />
                  <BillField
                    label="Valor nominal"
                    value={detailBill?.nominal_value ?? simpleBill?.nominal_value ?? null}
                  />
                  <BillField
                    label="Vencimento"
                    value={detailBill?.due_date ?? simpleBill?.due_date ?? null}
                  />
                  <BillField label="Situação" value={situacao} />
                  <BillField
                    label="Valor pago"
                    value={detailBill?.paid_value ?? simpleBill?.paid_value ?? null}
                  />
                  <BillField
                    label="Carteira"
                    value={
                      detailBill?.bankslip?.portfolio != null
                        ? String(detailBill.bankslip.portfolio)
                        : null
                    }
                  />
                  <BillField
                    label="Linha digitável"
                    value={detailBill?.bankslip?.digitable_line ?? null}
                  />
                  <BillField
                    label="Código de barras"
                    value={detailBill?.bankslip?.bar_code ?? null}
                  />
                  <BillField
                    label="Nosso Número (enviado ao Santander)"
                    value={result.bank_number_sent}
                  />
                  <BillField
                    label="Convênio (beneficiaryCode)"
                    value={result.beneficiary || simpleBill?.beneficiary_code || null}
                  />
                  <BillField
                    label="Bill ID"
                    value={result.bill_id || simpleBill?.bill_id || null}
                  />
                  <BillField
                    label="Data de emissão"
                    value={detailBill?.issue_date ?? simpleBill?.issue_date ?? null}
                  />
                  <BillField
                    label="Seu Número (clientNumber)"
                    value={detailBill?.client_number ?? simpleBill?.client_number ?? null}
                  />
                  <BillField
                    label="Código de retorno"
                    value={detailBill?.return_code ?? simpleBill?.return_code ?? null}
                  />
                </dl>

                {result.detail?.bill?.identity_note && (
                  <p className="text-[11px] text-amber-400">{result.detail.bill.identity_note}</p>
                )}

                {/* Consulta detalhada falhou: preserva os dados da simples e explica. */}
                {result.detail_failed && (
                  <div
                    className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs space-y-2"
                    role="status"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        Dados básicos do boleto foram obtidos na consulta simples, mas os dados
                        complementares (pagador, linha digitável, código de barras) NÃO foram
                        recuperados.
                        {detailMsg ? ' Motivo: ' + detailMsg : ''}
                      </span>
                    </div>

                    {(result.detail?.sanitized_json || result.detail?.http_status != null) && (
                      <details className="rounded-lg bg-[#08080b] border border-zinc-800 p-3">
                        <summary className="cursor-pointer text-xs text-zinc-300 font-medium select-none">
                          Diagnóstico — JSON original recebido do Santander (sanitizado)
                        </summary>
                        <div className="mt-2 space-y-1 text-[11px] font-mono text-zinc-400">
                          <p>HTTP: {result.detail?.http_status ?? '—'}</p>
                          <p>returnCode: {result.detail?.return_code || '—'}</p>
                          <p>duração da consulta: {result.detail?.duration_ms ?? '—'} ms</p>
                        </div>
                        <pre className="mt-2 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all">
                          {result.detail?.sanitized_json ?? '—'}
                        </pre>
                      </details>
                    )}
                  </div>
                )}
              </>
            )}

            {/* Diagnóstico da consulta simples quando ela é que falhou. */}
            {simpleFailed && result.simple.diagnosis?.sanitized_json && (
              <details className="rounded-lg bg-[#08080b] border border-zinc-800 p-3">
                <summary className="cursor-pointer text-xs text-zinc-300 font-medium select-none">
                  Diagnóstico da consulta simples — JSON original (sanitizado)
                </summary>
                <div className="mt-2 space-y-1 text-[11px] font-mono text-zinc-400">
                  <p>HTTP: {result.simple.diagnosis.http_status ?? '—'}</p>
                  <p>returnCode: {result.simple.diagnosis.return_code || '—'}</p>
                </div>
                <pre className="mt-2 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all">
                  {result.simple.diagnosis.sanitized_json}
                </pre>
              </details>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  )
}

/** Campo rótulo/valor do boleto; valor vazio vira “—”. */
function BillField({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-[11px] uppercase tracking-wide text-zinc-500">{label}</dt>
      <dd className="text-xs text-zinc-200 font-medium break-words">{value || '—'}</dd>
    </div>
  )
}
