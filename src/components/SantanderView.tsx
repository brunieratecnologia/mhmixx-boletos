import React, { useState, useEffect } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import {
  Building2,
  Key,
  Shield,
  Search,
  Wifi,
  Loader2,
  Lock,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Info,
  Copy,
  Check,
  FileText,
  Download,
  ExternalLink,
} from 'lucide-react'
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  getSantanderStatus,
  saveSantanderConfig,
  testSantanderGateway,
  GatewayTestResponse,
  consultBillComplete,
  requestBillPdf,
  BillPdfDownloadDiag,
  SantanderStatusResponse,
  BillConsultResponse,
  BillDetailResponse,
  BillCompleteResult,
  BillPdfResponse,
  SantanderEnvironment,
} from '@/services/santander'
import { toast } from 'sonner'
import { extractBillPdfErrorBody } from '@/lib/santanderPdfError'

/**
 * CORREÇÃO 01 — Nosso Número oficial: string de 1 a 13 dígitos.
 * Aceita o número completo com ou sem o separador de apresentação antes do
 * dígito verificador (ex.: "000000002533-0" → "0000000025330"). Preserva zeros
 * à esquerda e NUNCA converte para inteiro. É o valor efetivamente enviado ao
 * Santander e exibido na tela ("Número enviado ao Santander").
 */
function normalizeSentBankNumber(raw: string): string {
  const value = String(raw || '')
    .trim()
    .split('-')[0]
    .replace(/\s+/g, '')
  return value
}

const configSchema = z.object({
  // Em Produção o Client ID fica no Cloudflare Worker (SANTANDER_PROD_CLIENT_ID):
  // aqui o campo é opcional e a exigência só vale para Sandbox (validada no save).
  client_id: z.string().optional(),
  beneficiary_code: z.string().min(1, 'Informe o código do convênio (beneficiaryCode)'),
  name: z.string().min(1, 'Informe um nome de identificação'),
  gateway_url: z
    .string()
    .refine(
      (v) => v === '' || /^https:\/\/\S+$/.test(v),
      'A URL do gateway deve começar com https://',
    ),
})

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const d = new Date(value)
  return Number.isNaN(d.getTime())
    ? value
    : d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
}

type ConfigFormValues = z.infer<typeof configSchema>

const billSchema = z.object({
  bank_number: z.string().min(1, 'Informe o número do boleto no banco (bankNumber / nosso número)'),
  beneficiary_code: z.string().optional(),
})

type BillFormValues = z.infer<typeof billSchema>

/** Versão exibida nas telas (v0.0.30 — consulta coletiva GET
 * /production/workspaces/bank-slips: parâmetros opcionais dueDate inicial/final,
 * paymentDate inicial/final, bankNumber, clientNumber, _limit e _offset; query só
 * com os informados; diagnóstico 400 do Santander com TODAS as validações,
 * sanitizado recursivamente).
 * v0.0.31 — finalização: hooks PB repassam validation_messages/validation_details,
 * diagnóstico completo visível no painel em erros 400/502. */
const APP_VERSION = '0.0.31'

/** Valor monetário no formato brasileiro (ex.: 332.55 → "R$ 332,55"). */
function formatBRL(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return ''
  const n = typeof value === 'number' ? value : Number(String(value).replace(',', '.'))
  if (!Number.isFinite(n)) return String(value)
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(n)
}

/**
 * Data oficial do boleto no formato DD/MM/AAAA. A API do Santander devolve
 * "AAAA-MM-DD" (ou com hora); o valor já formatado ou inválido é preservado.
 */
function formatDateBR(value: string | null | undefined): string {
  if (!value) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim())
  if (m) return `${m[3]}/${m[2]}/${m[1]}`
  const d = new Date(value)
  if (!Number.isNaN(d.getTime())) {
    return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' })
  }
  return value
}

export default function SantanderView() {
  const [status, setStatus] = useState<SantanderStatusResponse | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(true)

  // Ações de teste (CORREÇÃO 05: único teste, via gateway Cloudflare Worker)

  // Teste via gateway Cloudflare Worker (executado pelo backend)
  const [testingGateway, setTestingGateway] = useState(false)
  const [gatewayResult, setGatewayResult] = useState<GatewayTestResponse | null>(null)

  // v0.0.14: TELA ÚNICA de consulta — Nosso Número + 1 botão. O sistema executa
  // a consulta simples homologada, compõe o Bill ID (beneficiaryCode.bankNumber)
  // e executa a detalhada internamente; o usuário não informa Bill ID nem tipoConsulta.
  const [consultingComplete, setConsultingComplete] = useState(false)
  const [completeResult, setCompleteResult] = useState<BillCompleteResult | null>(null)
  const [copiedJson, setCopiedJson] = useState(false)
  const [billIdUsed, setBillIdUsed] = useState<string | null>(null)

  // ETAPA 06 (v0.0.20): PDF oficial — solicitação com os dados JÁ consultados.
  const [pdfRequesting, setPdfRequesting] = useState(false)
  const [pdfStatus, setPdfStatus] = useState<'idle' | 'requesting' | 'ready' | 'error'>('idle')
  const [pdfResult, setPdfResult] = useState<BillPdfResponse | null>(null)
  const [pdfErrorMessage, setPdfErrorMessage] = useState<string | null>(null)

  // v0.0.12: Produção é o ambiente padrão para administradores autorizados;
  // Sandbox permanece disponível para testes futuros.
  const [environment, setEnvironment] = useState<SantanderEnvironment>('production')
  const isProd = environment === 'production'
  const envLabel = isProd ? 'Produção' : 'Sandbox'

  const configForm = useForm<ConfigFormValues>({
    resolver: zodResolver(configSchema),
    mode: 'onTouched',
    defaultValues: {
      client_id: '',
      beneficiary_code: '',
      name: 'Santander Sandbox Padrão',
      gateway_url: '',
    },
  })

  const billForm = useForm<BillFormValues>({
    resolver: zodResolver(billSchema),
    mode: 'onTouched',
    defaultValues: {
      bank_number: '',
      beneficiary_code: '',
    },
  })

  // v0.0.12: carrega o status e os campos da config DO ambiente selecionado —
  // Sandbox e Produção têm linhas, dados e status independentes.
  async function loadStatus(env: SantanderEnvironment) {
    setLoadingStatus(true)
    try {
      const data = await getSantanderStatus(env)
      setStatus(data)
      if (data.config) {
        configForm.reset({
          client_id: data.config.client_id || '',
          beneficiary_code: data.config.beneficiary_code || '',
          name: data.config.name || 'Santander ' + (env === 'production' ? 'Produção' : 'Sandbox'),
          gateway_url: data.config.gateway_url || '',
        })
        if (data.config.beneficiary_code) {
          billForm.setValue('beneficiary_code', data.config.beneficiary_code)
        }
      }
    } catch {
      toast.error('Erro ao buscar status do Santander (' + env + ')')
    } finally {
      setLoadingStatus(false)
    }
  }

  useEffect(() => {
    loadStatus(environment)
    // Resultados anteriores pertencem ao outro ambiente: limpa ao trocar.
    setGatewayResult(null)
    setCompleteResult(null)
    setBillIdUsed(null)
    setPdfStatus('idle')
    setPdfResult(null)
    setPdfErrorMessage(null)
  }, [environment])

  async function onSaveConfig(values: ConfigFormValues) {
    if (!isProd && !(values.client_id || '').trim()) {
      configForm.setError('client_id', { message: 'Informe o Client ID da aplicação Santander' })
      return
    }
    try {
      const res = await saveSantanderConfig({ ...values, environment })
      if (res.success) {
        toast.success(res.message || 'Configurações salvas com sucesso!')
        await loadStatus(environment)
      } else {
        toast.error('Erro ao salvar configurações.')
      }
    } catch {
      toast.error('Falha de comunicação ao salvar.')
    }
  }

  async function handleGatewayTest() {
    setTestingGateway(true)
    setGatewayResult(null)
    try {
      const res = await testSantanderGateway(environment)
      setGatewayResult(res)
      if (res.success) {
        toast.success(res.message || 'Gateway respondeu com token válido.')
      } else {
        toast.error(res.message || 'Falha no teste via gateway.')
      }
      await loadStatus(environment)
    } catch {
      toast.error('Erro ao executar teste via gateway.')
    } finally {
      setTestingGateway(false)
    }
  }

  const gatewayView = gatewayResult
    ? {
        ok: gatewayResult.success,
        santanderHttp: gatewayResult.http_status,
        gatewayHttp: gatewayResult.gateway_http_status,
        expiresAt: gatewayResult.expires_at,
        testedAt: gatewayResult.tested_at,
        message: gatewayResult.message,
      }
    : status?.last_gateway_test
      ? {
          ok: status.last_gateway_test.status === 'success',
          santanderHttp: status.last_gateway_test.http_status,
          gatewayHttp: null,
          expiresAt: null,
          testedAt: status.last_gateway_test.tested_at,
          message: status.last_gateway_test.summary,
        }
      : null

  /**
   * v0.0.14 — ÚNICO botão: executa a consulta simples homologada, recupera
   * beneficiaryCode e bankNumber retornados, compõe internamente o Bill ID
   * (beneficiaryCode.bankNumber) e executa a consulta detalhada bankslip,
   * combinando os dados das duas consultas.
   */
  async function onConsultBillComplete(values: BillFormValues) {
    setConsultingComplete(true)
    setCompleteResult(null)
    setBillIdUsed(null)
    setPdfStatus('idle')
    setPdfResult(null)
    setPdfErrorMessage(null)
    try {
      const res = await consultBillComplete({
        environment,
        bank_number: values.bank_number,
        beneficiary_code:
          values.beneficiary_code || configForm.getValues('beneficiary_code') || undefined,
      })
      setCompleteResult(res)
      const beneficiary =
        res.simple?.bill?.beneficiary_code ||
        values.beneficiary_code ||
        configForm.getValues('beneficiary_code') ||
        ''
      const sent = res.simple?.bill?.bank_number || res.simple?.query?.bank_number_sent || ''
      if (beneficiary && sent) setBillIdUsed(`${beneficiary}.${sent}`)
      if (res.simple?.success) {
        toast.success('Boleto consultado no Santander ' + envLabel + '!')
      } else {
        toast.error(res.simple?.message || 'Consulta simples sem dados do título.')
      }
      if (res.detail_warning) {
        toast.info('Dados complementares não recuperados: ' + res.detail_warning)
      }
    } catch {
      toast.error('Erro na consulta completa do boleto.')
    } finally {
      setConsultingComplete(false)
    }
  }

  function copyResultToClipboard(jsonObj: unknown) {
    const text = JSON.stringify(jsonObj, null, 2)
    navigator.clipboard.writeText(text).then(() => {
      setCopiedJson(true)
      toast.info('JSON copiado para a área de transferência.')
      setTimeout(() => setCopiedJson(false), 2000)
    })
  }

  /**
   * ETAPA 06 (v0.0.20) — Solicita o PDF OFICIAL do Santander usando os dados
   * JÁ recuperados na consulta completa (convênio, Nosso Número e documento do
   * pagador): o usuário não redigita nada. O backend devolve o ARQUIVO REAL em
   * base64 (o Worker baixa do link de 5 minutos imediatamente — o link nunca é
   * exposto ao navegador). Um novo link é solicitado a cada clique.
   */
  async function onRequestBillPdf() {
    const sentBankNumber =
      completeResult?.simple?.bill?.bank_number ||
      completeResult?.simple?.query?.bank_number_sent ||
      ''
    if (!sentBankNumber) return

    setPdfRequesting(true)
    setPdfStatus('requesting')
    setPdfErrorMessage(null)
    try {
      const res = await requestBillPdf({
        environment,
        bank_number: sentBankNumber,
        beneficiary_code:
          completeResult?.simple?.bill?.beneficiary_code ||
          billForm.getValues('beneficiary_code') ||
          configForm.getValues('beneficiary_code') ||
          undefined,
        payer_document_number: completeResult?.combined?.payer_document || undefined,
      })
      setPdfResult(res)
      if (res.success && res.pdf?.content_base64) {
        setPdfStatus('ready')
        toast.success('PDF oficial do boleto pronto para visualizar/baixar.')
      } else {
        setPdfStatus('error')
        setPdfErrorMessage(res.message || 'Falha na solicitação do PDF.')
        toast.error(res.message || 'Falha na solicitação do PDF.')
      }
    } catch (err) {
      // v0.0.23 — o hook devolve 502 (diagnóstico do Worker) ou 400 (BadRequestError)
      // com corpo {message, ...}. O SDK entrega esse corpo em err.response; o helper
      // extrai message, gateway e download para exibir a causa real no painel.
      setPdfStatus('error')
      const data = extractBillPdfErrorBody(err)
      if (data) {
        setPdfResult(data)
        const msg = data.message || 'Falha na solicitação do PDF.'
        setPdfErrorMessage(msg)
        toast.error(msg)
      } else {
        const msg = 'Falha de comunicação com o backend na solicitação do PDF.'
        setPdfErrorMessage(msg)
        toast.error(msg)
      }
    } finally {
      setPdfRequesting(false)
    }
  }

  /** Decodifica o base64 validado pelo backend em Uint8Array (binário real). */
  function pdfBytes(): Uint8Array<ArrayBuffer> | null {
    const b64 = pdfResult?.pdf?.content_base64
    if (!b64 || !pdfResult?.pdf?.signature_ok) return null
    try {
      const bin = window.atob(b64)
      const bytes = new Uint8Array(new ArrayBuffer(bin.length))
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      // Assinatura %PDF- (5 bytes: 25 50 44 46 2D), igual ao Worker.
      if (
        bytes.length < 5 ||
        bytes[0] !== 0x25 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x44 ||
        bytes[3] !== 0x46 ||
        bytes[4] !== 0x2d
      ) {
        return null
      }
      return bytes
    } catch {
      return null
    }
  }

  function pdfFileName(): string {
    const bankNumber =
      completeResult?.simple?.bill?.bank_number ||
      completeResult?.simple?.query?.bank_number_sent ||
      'santander'
    return 'boleto-' + bankNumber + '.pdf'
  }

  function viewBillPdf() {
    const bytes = pdfBytes()
    if (!bytes) {
      const msg =
        'O PDF recebido do backend não passou na validação (assinatura %PDF-). Solicite novamente.'
      setPdfStatus('error')
      setPdfErrorMessage(msg)
      toast.error(msg)
      return
    }
    const blob = new Blob([bytes], { type: 'application/pdf' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank', 'noopener,noreferrer')
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  function downloadBillPdf() {
    const bytes = pdfBytes()
    if (!bytes) {
      const msg =
        'O PDF recebido do backend não passou na validação (assinatura %PDF-). Solicite novamente.'
      setPdfStatus('error')
      setPdfErrorMessage(msg)
      toast.error(msg)
      return
    }
    const blob = new Blob([bytes], { type: 'application/pdf' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = pdfFileName()
    a.rel = 'noopener'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }

  /** Diagnóstico sanitizado (sem URL, SAS ou token) para exibir em tela —
   * v0.0.21: inclui hostname bloqueado pela allowlist e estágio do bloqueio. */
  function pdfDiagSummary(diag: BillPdfDownloadDiag | null | undefined): string | null {
    if (!diag) return null
    const parts: string[] = []
    if (diag.blocked_host) {
      const stage =
        diag.blocked_stage === 'redirect'
          ? 'bloqueio em redirecionamento'
          : diag.blocked_stage === 'initial'
            ? 'bloqueio no endereço inicial'
            : 'bloqueio'
      parts.push(stage + ' — host: ' + diag.blocked_host)
      if (diag.redirect_count != null && diag.redirect_count > 0) {
        parts.push('redirecionamentos anteriores: ' + diag.redirect_count)
      }
    }
    if (diag.link_http_status !== null && diag.link_http_status !== undefined) {
      parts.push('HTTP do link: ' + diag.link_http_status)
    }
    if (diag.download_http_status !== null && diag.download_http_status !== undefined) {
      parts.push('HTTP do download: ' + diag.download_http_status)
    }
    if (diag.download_final_host) parts.push('domínio final: ' + diag.download_final_host)
    if (diag.link_has_authorization_params) parts.push('parâmetros de autorização: presentes')
    else if (diag.link_has_query) parts.push('parâmetros de autorização: ausentes')
    if (diag.storage_error_code) parts.push('erro do armazenamento: ' + diag.storage_error_code)
    // v0.0.23 — validação de conteúdo do PDF.
    if (diag.pdf_signature_ok !== null && diag.pdf_signature_ok !== undefined) {
      parts.push('assinatura %PDF-: ' + (diag.pdf_signature_ok ? 'ok' : 'falha'))
    }
    if (diag.content_type_ok !== null && diag.content_type_ok !== undefined) {
      parts.push('Content-Type aceito: ' + (diag.content_type_ok ? 'sim' : 'não'))
    }
    if (diag.original_content_type) {
      parts.push('Content-Type de origem: ' + diag.original_content_type)
    }
    if (diag.normalized_content_type) {
      parts.push('tipo normalizado: ' + diag.normalized_content_type)
    }
    return parts.length ? parts.join(' · ') : null
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <Building2 className="h-6 w-6 text-orange-500" aria-hidden="true" />
            Integrações Santander
            <Badge
              className={
                environment === 'production'
                  ? 'bg-red-950/40 border border-red-500/30 text-red-400 font-mono text-xs'
                  : 'bg-orange-950/40 border border-orange-500/30 text-orange-400 font-mono text-xs'
              }
            >
              {environment === 'production' ? 'Produção' : 'Sandbox Oficial'}
            </Badge>
            <Badge
              variant="outline"
              className="bg-zinc-900/80 border-zinc-700 text-zinc-300 font-mono text-xs"
            >
              v{APP_VERSION}
            </Badge>
          </h1>
          <p className="text-xs text-zinc-400 mt-1">
            Gestão de credenciais públicas, autenticação mTLS/OAuth 2.0 e consulta unitária de
            boletos Santander.
          </p>
        </div>

        {/* ETAPA 04 (v0.0.10): seleção de ambiente Sandbox / Produção */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <div
            role="radiogroup"
            aria-label="Selecionar ambiente Santander"
            className="flex items-center bg-zinc-900/80 border border-zinc-800 rounded-lg p-1 gap-1"
          >
            <button
              type="button"
              role="radio"
              aria-checked={environment === 'sandbox'}
              onClick={() => setEnvironment('sandbox')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-500 ${
                environment === 'sandbox'
                  ? 'bg-orange-600 text-white'
                  : 'text-zinc-400 hover:text-white hover:bg-zinc-800'
              }`}
            >
              Sandbox
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={environment === 'production'}
              onClick={() => setEnvironment('production')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500 ${
                environment === 'production'
                  ? 'bg-red-700 text-white'
                  : 'text-zinc-400 hover:text-white hover:bg-zinc-800'
              }`}
            >
              Produção
            </button>
          </div>

          {/* Security Tag */}
          <div className="flex items-center gap-2 bg-zinc-900/80 border border-zinc-800 px-3 py-1.5 rounded-lg text-xs text-zinc-300">
            <Shield
              className={`h-4 w-4 shrink-0 ${environment === 'production' ? 'text-red-500' : 'text-orange-500'}`}
              aria-hidden="true"
            />
            <span>Somente Consulta • Sem emissão/alteração de boletos</span>
          </div>
        </div>
      </div>

      <Tabs defaultValue="credentials" className="space-y-4">
        <TabsList className="bg-zinc-900 border border-zinc-800 p-1">
          <TabsTrigger
            value="credentials"
            className="text-xs data-[state=active]:bg-orange-600 data-[state=active]:text-white"
          >
            Credenciais & Conexão
          </TabsTrigger>
          <TabsTrigger
            value="query"
            className="text-xs data-[state=active]:bg-orange-600 data-[state=active]:text-white"
          >
            Consulta de Boleto
          </TabsTrigger>
          <TabsTrigger
            value="security_vault"
            className="text-xs data-[state=active]:bg-orange-600 data-[state=active]:text-white"
          >
            Cofre de Segredos & mTLS Spike
          </TabsTrigger>
        </TabsList>

        {/* TAB 1: Credenciais & Conexão */}
        <TabsContent value="credentials" className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-4">
              <Card className="bg-[#121217] border-zinc-800 shadow-lg">
                <CardHeader>
                  <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                    <Key className="h-4 w-4 text-orange-500" aria-hidden="true" />
                    Parâmetros da Aplicação Santander ({envLabel})
                  </CardTitle>
                  <CardDescription className="text-xs text-zinc-400">
                    Insira os identificadores não-sigilosos da sua aplicação no Portal Developers
                    Santander.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <Form {...configForm}>
                    <form
                      noValidate
                      onSubmit={configForm.handleSubmit(onSaveConfig)}
                      className="space-y-4"
                    >
                      <FormField
                        control={configForm.control}
                        name="name"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs text-zinc-300">
                              Identificação da Configuração{' '}
                              <span className="text-orange-500" aria-hidden="true">
                                *
                              </span>
                            </FormLabel>
                            <FormControl>
                              <Input
                                placeholder="Santander Sandbox Padrão"
                                className="bg-[#181820] border-zinc-700/80 text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                                required
                                {...field}
                              />
                            </FormControl>
                            <FormMessage className="text-xs text-red-400" />
                          </FormItem>
                        )}
                      />

                      {isProd ? (
                        <div
                          className="p-3 rounded-lg bg-zinc-900/60 border border-zinc-800 space-y-1 text-xs"
                          role="note"
                        >
                          <div className="flex items-center gap-2 font-medium text-zinc-200">
                            <Lock className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                            Client ID e Client Secret gerenciados no Cloudflare Worker
                          </div>
                          <p className="text-zinc-400">
                            Em Produção as credenciais OAuth ficam exclusivamente nos secrets{' '}
                            <code className="font-mono text-zinc-300">
                              SANTANDER_PROD_CLIENT_ID
                            </code>{' '}
                            e{' '}
                            <code className="font-mono text-zinc-300">
                              SANTANDER_PROD_CLIENT_SECRET
                            </code>{' '}
                            do Worker — não são cadastradas nem exibidas aqui.
                          </p>
                        </div>
                      ) : (
                        <FormField
                          control={configForm.control}
                          name="client_id"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel className="text-xs text-zinc-300">
                                Client ID (X-Application-Key){' '}
                                <span className="text-orange-500" aria-hidden="true">
                                  *
                                </span>
                              </FormLabel>
                              <FormDescription className="text-[11px] text-zinc-400">
                                Identificador público da aplicação (apenas Sandbox).
                              </FormDescription>
                              <FormControl>
                                <Input
                                  placeholder="ex: 12345678-abcd-1234-ef00-123456789abc"
                                  spellCheck={false}
                                  autoComplete="off"
                                  className="bg-[#181820] border-zinc-700/80 font-mono text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                                  required
                                  {...field}
                                />
                              </FormControl>
                              <FormMessage className="text-xs text-red-400" />
                            </FormItem>
                          )}
                        />
                      )}

                      <FormField
                        control={configForm.control}
                        name="beneficiary_code"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs text-zinc-300">
                              Código do Convênio (beneficiaryCode){' '}
                              <span className="text-orange-500" aria-hidden="true">
                                *
                              </span>
                            </FormLabel>
                            <FormDescription className="text-[11px] text-zinc-400">
                              Código de beneficiário de cobrança da MHMIXX
                              {isProd
                                ? ' (convênio de produção: 006261558, editável pelo administrador)'
                                : ''}
                              .
                            </FormDescription>
                            <FormControl>
                              <Input
                                placeholder="ex: 00331234567"
                                inputMode="numeric"
                                autoComplete="off"
                                className="bg-[#181820] border-zinc-700/80 font-mono text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                                required
                                {...field}
                              />
                            </FormControl>
                            <FormMessage className="text-xs text-red-400" />
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={configForm.control}
                        name="gateway_url"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel className="text-xs text-zinc-300">
                              URL do Gateway mTLS (Cloudflare Worker)
                            </FormLabel>
                            <FormDescription className="text-[11px] text-zinc-400">
                              Endereço HTTPS do Worker. Opcional até o teste via gateway ser usado.
                            </FormDescription>
                            <FormControl>
                              <Input
                                type="url"
                                placeholder="https://seu-gateway.workers.dev/auth/token"
                                spellCheck={false}
                                autoComplete="off"
                                className="bg-[#181820] border-zinc-700/80 font-mono text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                                {...field}
                              />
                            </FormControl>
                            <FormMessage className="text-xs text-red-400" />
                          </FormItem>
                        )}
                      />

                      <div className="pt-2 flex flex-col sm:flex-row items-center gap-3">
                        <Button
                          type="submit"
                          disabled={configForm.formState.isSubmitting}
                          className="w-full sm:w-auto bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-5"
                        >
                          {configForm.formState.isSubmitting ? (
                            <>
                              <Loader2
                                className="mr-2 h-3.5 w-3.5 animate-spin"
                                aria-hidden="true"
                              />
                              Salvando...
                            </>
                          ) : (
                            'Salvar Configuração'
                          )}
                        </Button>

                        {/* CORREÇÃO 05: único botão de teste de conexão (o Worker obtém e
                            renova o Access Token automaticamente; sem solicitação manual). */}
                        <Button
                          type="button"
                          variant="outline"
                          onClick={handleGatewayTest}
                          disabled={testingGateway}
                          className="w-full sm:w-auto border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs gap-2"
                        >
                          {testingGateway ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : (
                            <Shield className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          <span>Testar Conexão Santander</span>
                        </Button>
                      </div>
                    </form>
                  </Form>
                </CardContent>
              </Card>

              {/* Resultado do teste via gateway (Skip Cloud → Worker → Santander) */}
              {gatewayView && (
                <Card
                  className={`border shadow-md ${gatewayView.ok ? 'bg-emerald-950/20 border-emerald-800/40' : 'bg-red-950/20 border-red-800/40'}`}
                  aria-live="polite"
                >
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm font-semibold flex items-center gap-2">
                      {gatewayView.ok ? (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                          <span className="text-emerald-400">Conexão via Gateway Confirmada</span>
                        </>
                      ) : (
                        <>
                          <XCircle className="h-4 w-4 text-red-400" aria-hidden="true" />
                          <span className="text-red-400">Falha no Teste via Gateway</span>
                        </>
                      )}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    <p className="text-zinc-300">{gatewayView.message}</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 rounded bg-black/40 font-mono text-[11px] text-zinc-400">
                      <div>
                        Status da conexão:{' '}
                        <span className="text-zinc-200">
                          {gatewayView.ok ? 'Conectado' : 'Falha'}
                        </span>
                      </div>
                      <div>
                        Código HTTP (Santander):{' '}
                        <span className="text-zinc-200">{gatewayView.santanderHttp ?? '—'}</span>
                      </div>
                      <div>
                        Código HTTP (gateway):{' '}
                        <span className="text-zinc-200">{gatewayView.gatewayHttp ?? '—'}</span>
                      </div>
                      <div>
                        Validade do token:{' '}
                        <span className="text-zinc-200">
                          {formatDateTime(gatewayView.expiresAt)}
                        </span>
                      </div>
                      <div className="sm:col-span-2">
                        Horário do último teste:{' '}
                        <span className="text-zinc-200">
                          {formatDateTime(gatewayView.testedAt)}
                        </span>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>

            {/* Coluna Lateral: Status & Diretrizes */}
            <div className="space-y-4">
              <Card className="bg-[#121217] border-zinc-800">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm font-semibold text-white flex items-center gap-2">
                    <Shield className="h-4 w-4 text-orange-500" aria-hidden="true" />
                    Regras de Proteção MHMIXX
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 text-xs text-zinc-400">
                  <div className="flex items-start gap-2">
                    <Lock className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>
                      <strong>Client Secret protegido:</strong>{' '}
                      {isProd
                        ? 'Gerenciado pelo Cloudflare Worker (SANTANDER_PROD_CLIENT_SECRET), nunca trafega no frontend.'
                        : 'Armazenado exclusivamente no cofre do backend Skip Cloud, nunca trafega no frontend.'}
                    </span>
                  </div>
                  <div className="flex items-start gap-2">
                    <Lock className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>
                      <strong>Certificados mTLS:</strong> Chaves privadas e arquivos PFX/PEM não são
                      expostos em tela nem em repositório.
                    </span>
                  </div>
                  <div className="flex items-start gap-2">
                    <AlertTriangle
                      className="h-4 w-4 text-orange-500 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <span>
                      <strong>Escopo Estrito v0.0.1:</strong> Operações de emissão, alteração ou
                      cancelamento de boletos estão desabilitadas.
                    </span>
                  </div>
                </CardContent>
              </Card>

              <Card className="bg-[#121217] border-zinc-800">
                <CardHeader className="pb-3">
                  <CardTitle className="text-sm font-semibold text-white">
                    Status da Conexão Atual
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-2 text-xs">
                  <div className="flex justify-between py-1 border-b border-zinc-800/80">
                    <span className="text-zinc-500">Ambiente:</span>
                    <Badge
                      variant="outline"
                      className={
                        isProd
                          ? 'text-[10px] uppercase font-mono border-red-700 text-red-400 bg-red-950/20'
                          : 'text-[10px] uppercase font-mono border-orange-700 text-orange-400 bg-orange-950/20'
                      }
                    >
                      {envLabel}
                    </Badge>
                  </div>
                  <div className="flex justify-between py-1 border-b border-zinc-800/80">
                    <span className="text-zinc-500">Último status:</span>
                    <Badge variant="outline" className="text-[10px] uppercase font-mono">
                      {status?.config?.last_connection_status || 'never_tested'}
                    </Badge>
                  </div>
                  <div className="flex justify-between py-1 border-b border-zinc-800/80">
                    <span className="text-zinc-500">Data do teste:</span>
                    <span className="text-zinc-300 font-mono text-[11px]">
                      {formatDateTime(status?.config?.last_connection_at)}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-400 pt-1">
                    {status?.config?.last_connection_message || 'Nenhum teste registrado.'}
                  </p>
                  <p className="text-[11px] text-zinc-500 pt-1">
                    Consulta de boletos {isProd ? 'reais' : 'de teste'} — convênio{' '}
                    <span className="font-mono text-zinc-400">
                      {configForm.watch('beneficiary_code') || '—'}
                    </span>
                    .
                  </p>
                </CardContent>
              </Card>
            </div>
          </div>
        </TabsContent>

        {/* TAB 3: Consulta de Boleto (v0.0.14 — TELA ÚNICA) */}
        <TabsContent value="query" className="space-y-4">
          <Card className="bg-[#121217] border-zinc-800 shadow-lg">
            <CardHeader>
              <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                <Search className="h-4 w-4 text-orange-500" aria-hidden="true" />
                Consultar Boleto Completo ({envLabel})
              </CardTitle>
              <CardDescription className="text-xs text-zinc-400">
                Uma única consulta: o sistema executa a consulta simples homologada, compõe o Bill
                ID (beneficiaryCode.bankNumber) e busca os dados complementares (pagador, linha
                digitável e código de barras) automaticamente.
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              <Form {...billForm}>
                <form
                  noValidate
                  onSubmit={billForm.handleSubmit(onConsultBillComplete)}
                  className="space-y-4 max-w-xl"
                >
                  {/* Convênio preenchido automaticamente (somente leitura). */}
                  <div className="flex flex-col gap-0.5">
                    <span className="text-xs text-zinc-300">Código do Convênio</span>
                    <Input
                      readOnly
                      aria-readonly="true"
                      value={configForm.watch('beneficiary_code') || ''}
                      placeholder="Definido nas Credenciais & Conexão"
                      className="bg-[#181820] border-zinc-700/80 font-mono text-zinc-400 placeholder:text-zinc-600 cursor-default"
                    />
                    <span className="text-[11px] text-zinc-500">
                      Preenchido automaticamente a partir das configurações do ambiente {envLabel}.
                    </span>
                  </div>

                  <FormField
                    control={billForm.control}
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
                          Número COMPLETO com zeros à esquerda (ex.: 0000000024350); aceita de 1 a
                          13 dígitos, com ou sem dígito verificador.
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

                  {/* ÚNICO botão — não pede Bill ID nem tipoConsulta. */}
                  <div className="flex flex-wrap gap-3">
                    <Button
                      type="submit"
                      disabled={consultingComplete}
                      className="bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-5 gap-2 shadow-[0_0_15px_rgba(234,88,12,0.3)]"
                    >
                      {consultingComplete ? (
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
                  </div>
                </form>
              </Form>

              {/* Resultado combinado (simples + detalhada) */}
              {completeResult && (
                <div className="mt-6 pt-4 border-t border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 flex-wrap">
                      <Badge
                        variant="outline"
                        className={`text-[10px] font-mono ${
                          completeResult.simple?.success
                            ? 'border-emerald-600 text-emerald-400 bg-emerald-950/20'
                            : 'border-amber-600 text-amber-400 bg-amber-950/20'
                        }`}
                      >
                        {completeResult.simple?.success
                          ? 'HTTP 200 — consulta concluída'
                          : completeResult.simple?.error_code || 'Consulta simples sem dados'}
                      </Badge>
                      {completeResult.simple?.success && completeResult.simple.overdue && (
                        <Badge className="bg-red-950/40 border border-red-500/40 text-red-300 font-mono text-[10px]">
                          Ativo e vencido
                        </Badge>
                      )}
                      {billIdUsed && (
                        <span className="text-[11px] text-zinc-500 font-mono">
                          Bill ID composto: {billIdUsed}
                        </span>
                      )}
                      <span className="text-xs font-medium text-white">
                        Dados do Boleto (Santander {envLabel}, via gateway mTLS)
                      </span>
                    </div>

                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copyResultToClipboard(completeResult)}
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

                  {completeResult.simple?.success && completeResult.simple.bill ? (
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 p-3 rounded-lg bg-[#0d0d12] border border-zinc-800 text-xs">
                      <BillField
                        label="Nosso Número (enviado ao Santander)"
                        value={completeResult.simple.bill.bank_number}
                      />
                      <BillField
                        label="Convênio (beneficiaryCode)"
                        value={completeResult.simple.bill.beneficiary_code}
                      />
                      <BillField
                        label="Data de emissão"
                        value={formatDateBR(completeResult.simple.bill.issue_date)}
                      />
                      <BillField
                        label="Vencimento"
                        value={formatDateBR(completeResult.combined.due_date)}
                      />
                      <BillField
                        label="Valor nominal"
                        value={formatBRL(completeResult.combined.nominal_value)}
                      />
                      <BillField
                        label="Situação"
                        value={
                          completeResult.combined.status
                            ? completeResult.simple.bill.status_complement
                              ? `${completeResult.combined.status} — ${completeResult.simple.bill.status_complement}`
                              : completeResult.combined.status
                            : null
                        }
                      />
                      <BillField
                        label="Valor pago"
                        value={formatBRL(completeResult.combined.paid_value)}
                      />
                      <BillField
                        label="Carteira (portfolio)"
                        value={completeResult.combined.portfolio}
                      />
                      <BillField
                        label="Nome do pagador"
                        value={completeResult.combined.payer_name}
                      />
                      <BillField
                        label="CPF/CNPJ do pagador"
                        value={
                          completeResult.combined.payer_document
                            ? `${completeResult.combined.payer_document_type || 'Documento'}: ${completeResult.combined.payer_document}`
                            : null
                        }
                      />
                      <BillField
                        label="Linha Digitável"
                        value={completeResult.combined.digitable_line}
                      />
                      <BillField
                        label="Código de Barras"
                        value={completeResult.combined.bar_code}
                      />
                      <BillField
                        label="Seu Número (clientNumber)"
                        value={completeResult.simple.bill.client_number}
                      />
                      <BillField
                        label="Documento do beneficiário"
                        value={completeResult.simple.bill.document_number_beneficiary}
                      />
                      <BillField
                        label="Controle do participante"
                        value={completeResult.simple.bill.participant_code}
                      />
                      {completeResult.simple.bill.return_code && (
                        <BillField
                          label="Código de retorno"
                          value={completeResult.simple.bill.return_code}
                        />
                      )}
                    </dl>
                  ) : (
                    <div className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs flex items-start gap-2">
                      <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        {completeResult.simple?.message ||
                          'Não foi possível obter os dados do boleto para os parâmetros informados.'}
                      </span>
                    </div>
                  )}

                  {/* Dados complementares não recuperados — preserva os da simples. */}
                  {completeResult.detail_warning && (
                    <div className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs flex items-start gap-2">
                      <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        Dados complementares (pagador, linha digitável, código de barras) não foram
                        recuperados: {completeResult.detail_warning}
                        {completeResult.detail_error_code
                          ? ' (' + completeResult.detail_error_code + ')'
                          : ''}
                      </span>
                    </div>
                  )}

                  {!completeResult.simple?.success && completeResult.simple?.gateway?.trace_id && (
                    <p className="text-[11px] text-zinc-500 font-mono">
                      trace_id: {completeResult.simple.gateway.trace_id}
                    </p>
                  )}

                  {/* v0.0.30 — diagnóstico completo da validação do Santander (400/502):
                      TODAS as mensagens (não só a primeira) e estrutura aninhada
                      sanitizada, para identificar o parâmetro rejeitado. */}
                  {!completeResult.simple?.success &&
                    (completeResult.simple?.gateway?.validation_messages?.length ||
                      completeResult.simple?.gateway?.validation_details) && (
                      <details className="rounded-lg bg-red-950/20 border border-red-800/40 p-3">
                        <summary className="cursor-pointer text-xs text-red-300 font-medium select-none">
                          Diagnóstico da validação do Santander (sanitizado — sem credenciais)
                        </summary>
                        {completeResult.simple?.gateway?.http_status != null && (
                          <p className="mt-2 text-[11px] font-mono text-red-300">
                            HTTP original: {completeResult.simple.gateway.http_status}
                          </p>
                        )}
                        {completeResult.simple?.gateway?.trace_id && (
                          <p className="text-[11px] font-mono text-red-300">
                            trace_id: {completeResult.simple.gateway.trace_id}
                          </p>
                        )}
                        {completeResult.simple?.gateway?.validation_messages?.length ? (
                          <ul className="mt-2 list-disc pl-5 space-y-0.5 text-[11px] font-mono text-amber-200">
                            {completeResult.simple.gateway.validation_messages.map((m, i) => (
                              <li key={i}>{m}</li>
                            ))}
                          </ul>
                        ) : null}
                        {completeResult.simple?.gateway?.validation_details != null && (
                          <pre className="mt-2 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all max-h-64 overflow-auto">
                            {JSON.stringify(
                              completeResult.simple.gateway.validation_details,
                              null,
                              2,
                            )}
                          </pre>
                        )}
                      </details>
                    )}

                  {/* Diagnóstico da detalhada (JSON original sanitizado) */}
                  {completeResult.detail && (
                    <details className="rounded-lg bg-[#08080b] border border-zinc-800 p-3">
                      <summary className="cursor-pointer text-xs text-zinc-300 font-medium select-none">
                        Diagnóstico — JSON original da consulta detalhada (sanitizado)
                      </summary>
                      <div className="mt-2 space-y-1 text-[11px] font-mono text-zinc-400">
                        <p>HTTP: {completeResult.detail.http_status ?? '—'}</p>
                        <p>returnCode: {completeResult.detail.return_code || '—'}</p>
                        <p>
                          mensagem:{' '}
                          {completeResult.detail.sanitized_message ||
                            completeResult.detail.message ||
                            '—'}
                        </p>
                        <p>duração da consulta: {completeResult.detail.duration_ms ?? '—'} ms</p>
                      </div>
                      <pre className="mt-2 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all">
                        {JSON.stringify(
                          completeResult.detail.sanitized_json ?? completeResult.detail,
                          null,
                          2,
                        )}
                      </pre>
                    </details>
                  )}

                  {/* ETAPA 06 (v0.0.20) — Segunda via OFICIAL em PDF (arquivo real, sem link). */}
                  {completeResult.simple?.success && (
                    <div className="rounded-lg bg-[#0d0d12] border border-zinc-800 p-3 space-y-2.5">
                      <div className="flex items-center gap-2">
                        <FileText className="h-4 w-4 text-orange-500" aria-hidden="true" />
                        <span className="text-xs font-medium text-white">
                          Segunda via oficial em PDF (Etapa 06)
                        </span>
                        {pdfStatus === 'requesting' && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-mono border-amber-600 text-amber-400 bg-amber-950/20"
                          >
                            Solicitando...
                          </Badge>
                        )}
                        {pdfStatus === 'ready' && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-mono border-emerald-600 text-emerald-400 bg-emerald-950/20"
                          >
                            PDF pronto
                          </Badge>
                        )}
                        {pdfStatus === 'error' && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-mono border-red-600 text-red-400 bg-red-950/20"
                          >
                            Erro
                          </Badge>
                        )}
                      </div>

                      {pdfStatus === 'error' && pdfErrorMessage && (
                        <div
                          className="p-2 rounded bg-red-950/20 border border-red-800/40 text-red-300 text-xs space-y-1"
                          role="alert"
                        >
                          <div className="flex items-start gap-2">
                            <AlertTriangle
                              className="h-3.5 w-3.5 shrink-0 mt-0.5"
                              aria-hidden="true"
                            />
                            <span>{pdfErrorMessage}</span>
                          </div>
                          {pdfResult?.gateway?.error_stage && (
                            <p className="font-mono text-[10px] text-red-400/80">
                              etapa da falha: {pdfResult.gateway.error_stage} · HTTP do gateway:{' '}
                              {pdfResult.gateway.http_status ?? '—'}
                            </p>
                          )}
                          {pdfDiagSummary(pdfResult?.pdf?.download || pdfResult?.download) && (
                            <p className="font-mono text-[10px] text-red-400/80 break-all">
                              {pdfDiagSummary(pdfResult?.pdf?.download || pdfResult?.download)}
                            </p>
                          )}
                        </div>
                      )}
                      {pdfStatus === 'ready' && pdfResult?.pdf && (
                        <p className="text-[11px] text-zinc-400 font-mono">
                          PDF real ({(pdfResult.pdf.size_bytes / 1024).toFixed(0)} KB,{' '}
                          {pdfResult.pdf.content_type || 'application/pdf'}) · domínio:{' '}
                          {pdfResult.pdf.link_host || 'santander.com.br'} · gerado em{' '}
                          {pdfResult.pdf.generated_at
                            ? formatDateBR(pdfResult.pdf.generated_at)
                            : '—'}
                        </p>
                      )}
                      {pdfStatus === 'idle' && (
                        <p className="text-[11px] text-zinc-500">
                          Use os botões abaixo para solicitar a segunda via oficial em PDF — os
                          dados do boleto consultado são reutilizados automaticamente.
                        </p>
                      )}

                      <div className="flex flex-wrap gap-2.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={onRequestBillPdf}
                          disabled={pdfRequesting || pdfStatus === 'ready'}
                          className="border-zinc-700 text-zinc-200 hover:text-white hover:bg-zinc-800 text-xs h-8 gap-1.5"
                        >
                          {pdfRequesting ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              <span>Solicitando PDF...</span>
                            </>
                          ) : (
                            <>
                              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Solicitar PDF</span>
                            </>
                          )}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={viewBillPdf}
                          disabled={pdfStatus !== 'ready'}
                          aria-label="Visualizar o boleto em PDF em nova aba"
                          className="border-zinc-700 text-zinc-200 hover:text-white hover:bg-zinc-800 text-xs h-8 gap-1.5"
                        >
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Visualizar Boleto PDF</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={downloadBillPdf}
                          disabled={pdfStatus !== 'ready'}
                          aria-label="Baixar o boleto em PDF"
                          className="border-zinc-700 text-zinc-200 hover:text-white hover:bg-zinc-800 text-xs h-8 gap-1.5"
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Baixar Boleto PDF</span>
                        </Button>
                      </div>
                    </div>
                  )}

                  <div className="relative rounded-lg bg-[#08080b] border border-zinc-800 p-3 overflow-x-auto max-h-96">
                    <pre className="text-xs font-mono text-zinc-300 whitespace-pre">
                      {JSON.stringify(completeResult, null, 2)}
                    </pre>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 4: Cofre de Segredos & Spike mTLS */}
        <TabsContent value="security_vault" className="space-y-4">
          <Card className="bg-[#121217] border-zinc-800 shadow-lg">
            <CardHeader>
              <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                <Shield className="h-4 w-4 text-orange-500" aria-hidden="true" />
                Cofre Seguro de Backend & Spike de mTLS Santander
              </CardTitle>
              <CardDescription className="text-xs text-zinc-400">
                Verificação técnica dos requisitos bancários oficiais e isolamento de credenciais
                sigilosas.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="p-4 rounded-lg bg-zinc-900/60 border border-zinc-800 space-y-3">
                  <h3 className="font-semibold text-zinc-200 flex items-center gap-2">
                    <Lock className="h-4 w-4 text-orange-500" aria-hidden="true" />
                    Status do Cofre de Segredos (Backend)
                  </h3>
                  <div className="space-y-2 text-zinc-400">
                    <div className="flex justify-between items-center py-1 border-b border-zinc-800">
                      <span>SANTANDER_CLIENT_SECRET:</span>
                      <Badge
                        variant="outline"
                        className={
                          status?.backend_secrets.client_secret_present
                            ? 'text-emerald-400 border-emerald-800 bg-emerald-950/20'
                            : 'text-amber-400 border-amber-800'
                        }
                      >
                        {status?.backend_secrets.client_secret_present
                          ? 'Presente no cofre'
                          : 'Ausente no cofre'}
                      </Badge>
                    </div>
                    <div className="flex justify-between items-center py-1 border-b border-zinc-800">
                      <span>Certificado Digital (PFX/PEM):</span>
                      <Badge
                        variant="outline"
                        className={
                          status?.backend_secrets.certificate_present
                            ? 'text-emerald-400 border-emerald-800 bg-emerald-950/20'
                            : 'text-zinc-500 border-zinc-800'
                        }
                      >
                        {status?.backend_secrets.type}
                      </Badge>
                    </div>
                    <div className="flex justify-between items-center py-1">
                      <span>Chave Privada ICP-Brasil:</span>
                      <Badge
                        variant="outline"
                        className={
                          status?.backend_secrets.private_key_present
                            ? 'text-emerald-400 border-emerald-800 bg-emerald-950/20'
                            : 'text-zinc-500 border-zinc-800'
                        }
                      >
                        {status?.backend_secrets.private_key_present
                          ? 'Configurada'
                          : 'Não configurada'}
                      </Badge>
                    </div>
                  </div>
                </div>

                <div className="p-4 rounded-lg bg-zinc-900/60 border border-zinc-800 space-y-3">
                  <h3 className="font-semibold text-zinc-200 flex items-center gap-2">
                    <Wifi className="h-4 w-4 text-orange-500" aria-hidden="true" />
                    Spike Obrigatória: Avaliação de Suporte mTLS
                  </h3>
                  <div className="space-y-2 text-zinc-400 text-xs">
                    <p>
                      <strong>Diagnóstico do Runtime Backend:</strong> {status?.mtls_spike?.reason}
                    </p>
                    <p className="text-zinc-400">
                      <strong>Conclusão do Spike:</strong> As rotas de backend{' '}
                      <code className="text-orange-400 font-mono">/backend/v1/santander/*</code>{' '}
                      estão totalmente implementadas de forma isolada, realizando chamadas HTTPS
                      reais com validação TLS.
                    </p>
                    <p className="text-zinc-400">
                      Caso o Santander exija injeção de certificado x509 direto no handshake TLS sem
                      proxy, a arquitetura está modularizada para o fallback de serviço
                      intermediário externo sem impactar a interface ou o banco.
                    </p>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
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
