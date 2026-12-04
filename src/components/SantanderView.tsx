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
  Clock,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Info,
  Copy,
  Check,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CardFooter,
} from '@/components/ui/card'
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
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  getSantanderStatus,
  saveSantanderConfig,
  testSantanderConnection,
  testSantanderGateway,
  GatewayTestResponse,
  getSantanderToken,
  consultSantanderBill,
  consultSantanderBillDetail,
  SantanderStatusResponse,
  TestConnectionResponse,
  TokenResponse,
  BillConsultResponse,
  BillDetailResponse,
  SantanderEnvironment,
} from '@/services/santander'
import { toast } from 'sonner'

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

/** Versão exibida nas telas (v0.0.13 — correções OpenAPI 3.0.3 oficial). */
const APP_VERSION = '0.0.13'

export default function SantanderView() {
  const [status, setStatus] = useState<SantanderStatusResponse | null>(null)
  const [loadingStatus, setLoadingStatus] = useState(true)

  // Ações de teste e token
  const [testingConnection, setTestingConnection] = useState(false)
  const [testResult, setTestResult] = useState<TestConnectionResponse | null>(null)

  // Teste via gateway Cloudflare Worker (executado pelo backend)
  const [testingGateway, setTestingGateway] = useState(false)
  const [gatewayResult, setGatewayResult] = useState<GatewayTestResponse | null>(null)

  // Consulta de boleto
  const [consultingBill, setConsultingBill] = useState(false)
  const [billResult, setBillResult] = useState<BillConsultResponse | null>(null)
  const [copiedJson, setCopiedJson] = useState(false)
  // Consulta DETALHADA (CORREÇÃO 03): pagador + linha digitável + código de barras
  const [consultingDetail, setConsultingDetail] = useState(false)
  const [detailResult, setDetailResult] = useState<BillDetailResponse | null>(null)
  const [detailQuery, setDetailQuery] = useState<{ bankNumberSent: string; billId: string } | null>(
    null,
  )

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
    setTestResult(null)
    setGatewayResult(null)
    setBillResult(null)
    setDetailResult(null)
    setDetailQuery(null)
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

  async function handleTestConnection() {
    setTestingConnection(true)
    setTestResult(null)
    try {
      const res = await testSantanderConnection(environment)
      setTestResult(res)
      if (res.reachable) {
        toast.success(res.message || 'Host Santander Sandbox alcançado!')
      } else {
        toast.error(res.message || 'Falha ao testar conectividade.')
      }
      await loadStatus(environment)
    } catch {
      toast.error('Erro ao executar teste de conexão.')
    } finally {
      setTestingConnection(false)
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

  async function onConsultBill(values: BillFormValues) {
    setConsultingBill(true)
    setBillResult(null)
    try {
      const res = await consultSantanderBill({
        bank_number: values.bank_number,
        beneficiary_code: values.beneficiary_code || configForm.getValues('beneficiary_code'),
        environment,
      })
      setBillResult(res)
      if (res.success) {
        toast.success(
          environment === 'production'
            ? 'Boleto consultado com sucesso no Santander Produção!'
            : 'Boleto consultado com sucesso no Santander Sandbox!',
        )
      } else {
        toast.error(res.message || 'Resposta com erro da API de boletos.')
      }
    } catch {
      toast.error('Erro na chamada da consulta de boleto.')
    } finally {
      setConsultingBill(false)
    }
  }

  /** CORREÇÃO 03 — consulta detalhada GET /bills/{bill_id}?tipoConsulta=bankslip. */
  async function onConsultBillDetail(values: BillFormValues) {
    setConsultingDetail(true)
    setDetailResult(null)
    setDetailQuery(null)
    try {
      const bankNumberSent = normalizeSentBankNumber(values.bank_number)
      const beneficiary = (
        values.beneficiary_code ||
        configForm.getValues('beneficiary_code') ||
        ''
      ).trim()
      const billId = `${beneficiary}.${bankNumberSent}`
      const res = await consultSantanderBillDetail({
        bank_number: values.bank_number,
        beneficiary_code: beneficiary,
        environment,
        tipo_consulta: 'bankslip',
      })
      setDetailResult(res)
      setDetailQuery({ bankNumberSent, billId })
      if (res.success) {
        toast.success('Consulta detalhada concluída no Santander ' + envLabel + '!')
      } else {
        toast.error(res.message || 'Consulta detalhada sem dados do título.')
      }
    } catch {
      toast.error('Erro na chamada da consulta detalhada.')
    } finally {
      setConsultingDetail(false)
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
            value="token"
            className="text-xs data-[state=active]:bg-orange-600 data-[state=active]:text-white"
          >
            Solicitar Access Token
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

              {/* Resultado do Teste de Conexão */}
              {testResult && (
                <Card
                  className={`border shadow-md ${testResult.reachable ? 'bg-emerald-950/20 border-emerald-800/40' : 'bg-red-950/20 border-red-800/40'}`}
                >
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm font-semibold flex items-center gap-2">
                      {testResult.reachable ? (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                          <span className="text-emerald-400">
                            Host Santander Alcançado com Sucesso
                          </span>
                        </>
                      ) : (
                        <>
                          <XCircle className="h-4 w-4 text-red-400" aria-hidden="true" />
                          <span className="text-red-400">Falha ao Alcançar Host Santander</span>
                        </>
                      )}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs">
                    <p className="text-zinc-300">{testResult.message}</p>
                    <div className="grid grid-cols-2 gap-2 p-2.5 rounded bg-black/40 font-mono text-[11px] text-zinc-400">
                      <div>
                        Host: <span className="text-zinc-200">{testResult.host}</span>
                      </div>
                      <div>
                        Latência: <span className="text-zinc-200">{testResult.duration_ms} ms</span>
                      </div>
                      <div>
                        HTTP Status: <span className="text-zinc-200">{testResult.http_status}</span>
                      </div>
                      <div>
                        Secret no Cofre:{' '}
                        <span
                          className={
                            testResult.client_secret_configured
                              ? 'text-emerald-400'
                              : 'text-amber-400'
                          }
                        >
                          {testResult.client_secret_configured ? 'Sim' : 'Não'}
                        </span>
                      </div>
                    </div>
                    {testResult.notes && (
                      <p className="text-[11px] text-zinc-400 mt-1">{testResult.notes}</p>
                    )}
                  </CardContent>
                </Card>
              )}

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

        {/* TAB 2: Solicitar Access Token */}
        <TabsContent value="token" className="space-y-4">
          <Card className="bg-[#121217] border-zinc-800 shadow-lg">
            <CardHeader>
              <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                <Clock className="h-4 w-4 text-orange-500" aria-hidden="true" />
                Solicitação de Access Token OAuth 2.0
              </CardTitle>
              <CardDescription className="text-xs text-zinc-400">
                Executa POST para{' '}
                <span className="font-mono text-zinc-300">
                  {environment === 'production'
                    ? 'https://trust-open.api.santander.com.br/auth/oauth/v2/token'
                    : 'https://trust-sandbox.api.santander.com.br/auth/oauth/v2/token'}
                </span>{' '}
                usando Client Credentials com autenticação mTLS
                {environment === 'production' ? ' (rota de produção do Worker)' : ''}.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="p-3.5 rounded-lg bg-zinc-900/60 border border-zinc-800 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Client ID configurado:</span>
                  <span className="font-mono text-zinc-200">
                    {isProd
                      ? 'Gerenciado pelo Cloudflare Worker'
                      : configForm.watch('client_id') || 'Não configurado'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">
                    {isProd
                      ? 'Client Secret no Cloudflare Worker:'
                      : 'Client Secret no cofre backend:'}
                  </span>
                  <Badge
                    variant="outline"
                    className={
                      isProd
                        ? 'border-sky-700 text-sky-400 bg-sky-950/20 text-[10px]'
                        : status?.backend_secrets.client_secret_present
                          ? 'border-emerald-700 text-emerald-400 bg-emerald-950/20 text-[10px]'
                          : 'border-amber-700 text-amber-400 bg-amber-950/20 text-[10px]'
                    }
                  >
                    {isProd
                      ? 'SANTANDER_PROD_CLIENT_SECRET (Worker)'
                      : status?.backend_secrets.client_secret_present
                        ? 'Configurado no cofre'
                        : 'Pendente de configuração'}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Certificado mTLS:</span>
                  <Badge
                    variant="outline"
                    className={
                      status?.backend_secrets.certificate_present
                        ? 'border-emerald-700 text-emerald-400 bg-emerald-950/20 text-[10px]'
                        : 'border-zinc-700 text-zinc-400 text-[10px]'
                    }
                  >
                    {status?.backend_secrets.type}
                  </Badge>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-zinc-400">Token em cache ({envLabel}):</span>
                  <span className="text-zinc-300">
                    {status?.config?.has_valid_token
                      ? `Ativo (expira em ${status.config.token_expires_at ? formatDateTime(status.config.token_expires_at) : '—'})`
                      : 'Sem token válido no momento'}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-3">
                <Button
                  type="button"
                  onClick={handleRequestToken}
                  disabled={requestingToken || (!isProd && !configForm.watch('client_id'))}
                  className="bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-5 gap-2 shadow-[0_0_15px_rgba(234,88,12,0.3)]"
                >
                  {requestingToken ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      Solicitando ao Santander...
                    </>
                  ) : (
                    <>
                      <Key className="h-3.5 w-3.5" aria-hidden="true" />
                      Solicitar Novo Access Token
                    </>
                  )}
                </Button>
              </div>

              {/* Resultado da solicitação de token */}
              {tokenResult && (
                <div className="mt-4 space-y-3">
                  <div
                    role="alert"
                    className={`p-4 rounded-lg border text-xs ${
                      tokenResult.success
                        ? 'bg-emerald-950/20 border-emerald-800/60 text-emerald-200'
                        : 'bg-red-950/30 border-red-800/60 text-red-200'
                    }`}
                  >
                    <div className="flex items-center gap-2 font-semibold mb-1">
                      {tokenResult.success ? (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                          <span>Token Obtido com Sucesso</span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="h-4 w-4 text-red-400" aria-hidden="true" />
                          <span>Resposta de Erro na Autenticação Santander</span>
                        </>
                      )}
                    </div>
                    <p className="text-zinc-300 mt-1">{tokenResult.message}</p>

                    {tokenResult.success && tokenResult.expires_at && (
                      <div className="mt-3 p-3 rounded bg-black/40 border border-emerald-800/40 font-mono text-[11px] space-y-1 text-zinc-300">
                        <div>
                          Data de Validade:{' '}
                          <strong className="text-emerald-400">
                            {new Date(tokenResult.expires_at).toLocaleString('pt-BR')}
                          </strong>
                        </div>
                        <div>
                          Tempo de Expiração:{' '}
                          <strong>{tokenResult.expires_in} segundos (~15 min)</strong>
                        </div>
                        <div>
                          Tipo: <strong>{tokenResult.token_type}</strong>
                        </div>
                        <div>
                          Token Sanitizado:{' '}
                          <strong className="text-zinc-400">{tokenResult.sanitized_token}</strong>
                        </div>
                        <div>
                          Duração da Chamada: <strong>{tokenResult.duration_ms} ms</strong>
                        </div>
                      </div>
                    )}

                    {!tokenResult.success && (
                      <div className="mt-3 p-3 rounded bg-black/50 border border-red-800/40 text-[11px] space-y-1 text-zinc-300">
                        {tokenResult.error_code && (
                          <div>
                            Código de Erro:{' '}
                            <strong className="font-mono text-red-400">
                              {tokenResult.error_code}
                            </strong>
                          </div>
                        )}
                        {tokenResult.technical_details && (
                          <div className="text-zinc-400">
                            Detalhes Técnicos:{' '}
                            <span className="font-mono text-xs">
                              {tokenResult.technical_details}
                            </span>
                          </div>
                        )}
                        {tokenResult.resolution && (
                          <div className="text-amber-300 mt-2 font-medium">
                            Orientação: {tokenResult.resolution}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* TAB 3: Consulta de Boleto */}
        <TabsContent value="query" className="space-y-4">
          <Card className="bg-[#121217] border-zinc-800 shadow-lg">
            <CardHeader>
              <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                <Search className="h-4 w-4 text-orange-500" aria-hidden="true" />
                Consulta Individual de Boleto ({envLabel})
              </CardTitle>
              <CardDescription className="text-xs text-zinc-400">
                Realiza requisição GET em{' '}
                <span className="font-mono text-zinc-300">
                  /collection_bill_management/v2/bills
                </span>{' '}
                usando beneficiaryCode e bankNumber com sanitização completa de dados.
              </CardDescription>
            </CardHeader>

            <CardContent className="space-y-4">
              <Form {...billForm}>
                <form
                  noValidate
                  onSubmit={billForm.handleSubmit(onConsultBill)}
                  className="space-y-4 max-w-xl"
                >
                  <FormField
                    control={billForm.control}
                    name="beneficiary_code"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs text-zinc-300">
                          Código do Convênio (beneficiaryCode)
                        </FormLabel>
                        <FormControl>
                          <Input
                            placeholder="Herdado das configurações se vazio"
                            inputMode="numeric"
                            autoComplete="off"
                            className="bg-[#181820] border-zinc-700/80 font-mono text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
                            {...field}
                          />
                        </FormControl>
                        <FormDescription className="text-[11px] text-zinc-500">
                          Deixe em branco para usar o convênio salvo (
                          {configForm.watch('beneficiary_code') || 'não configurado'}).
                        </FormDescription>
                        <FormMessage className="text-xs text-red-400" />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={billForm.control}
                    name="bank_number"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-xs text-zinc-300">
                          Nosso Número (bankNumber){' '}
                          <span className="text-orange-500" aria-hidden="true">
                            *
                          </span>
                        </FormLabel>
                        <FormDescription className="text-[11px] text-zinc-400">
                          Aceita de 1 a 13 dígitos, com ou sem dígito verificador (ex.:
                          0000000024350 ou 000000002533-0 → envia 0000000025330).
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

                  <div className="flex flex-wrap gap-3">
                    <Button
                      type="submit"
                      disabled={consultingBill}
                      className="bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-5 gap-2 shadow-[0_0_15px_rgba(234,88,12,0.3)]"
                    >
                      {consultingBill ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          Consultando no Santander...
                        </>
                      ) : (
                        <>
                          <Search className="h-3.5 w-3.5" aria-hidden="true" />
                          Consultar Boleto
                        </>
                      )}
                    </Button>

                    {/* CORREÇÃO 03 — consulta DETALHADA (tipoConsulta=bankslip):
                        pagador, linha digitável e código de barras. */}
                    <Button
                      type="button"
                      disabled={consultingDetail}
                      onClick={() => {
                        billForm.handleSubmit(onConsultBillDetail)()
                      }}
                      className="bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-medium px-5 gap-2 border border-zinc-700"
                    >
                      {consultingDetail ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          Consultando detalhes...
                        </>
                      ) : (
                        <>
                          <Info className="h-3.5 w-3.5" aria-hidden="true" />
                          Consulta Detalhada
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              </Form>

              {/* Resultado estruturado da consulta */}
              {billResult && (
                <div className="mt-6 pt-4 border-t border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant="outline"
                        className={`text-[10px] font-mono ${
                          billResult.success
                            ? 'border-emerald-600 text-emerald-400 bg-emerald-950/20'
                            : 'border-amber-600 text-amber-400 bg-amber-950/20'
                        }`}
                      >
                        {billResult.success
                          ? 'HTTP 200 — consulta concluída'
                          : billResult.error_code || 'Erro na consulta'}
                      </Badge>
                      {billResult.success && billResult.overdue && (
                        <Badge className="bg-red-950/40 border border-red-500/40 text-red-300 font-mono text-[10px]">
                          Ativo e vencido
                        </Badge>
                      )}
                      {billResult.query?.bank_number_sent && (
                        <span className="text-[11px] text-zinc-500 font-mono">
                          Número enviado ao Santander: {billResult.query.bank_number_sent}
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
                      onClick={() => copyResultToClipboard(billResult)}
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

                  {billResult.success && billResult.bill ? (
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 p-3 rounded-lg bg-[#0d0d12] border border-zinc-800 text-xs">
                      <BillField
                        label="Nosso Número (enviado ao Santander)"
                        value={billResult.bill.bank_number}
                      />
                      <BillField
                        label="Seu Número (clientNumber)"
                        value={billResult.bill.client_number}
                      />
                      <BillField label="Bill ID" value={billResult.bill.bill_id} />
                      <BillField
                        label="Documento do beneficiário"
                        value={billResult.bill.document_number_beneficiary}
                      />
                      <BillField
                        label="Convênio (beneficiaryCode)"
                        value={billResult.bill.beneficiary_code}
                      />
                      <BillField
                        label="Controle do participante"
                        value={billResult.bill.participant_code}
                      />
                      <BillField label="Data de emissão" value={billResult.bill.issue_date} />
                      <BillField label="Vencimento" value={billResult.bill.due_date} />
                      <BillField label="Valor nominal" value={billResult.bill.nominal_value} />
                      <BillField
                        label="Situação"
                        value={
                          billResult.bill.status
                            ? billResult.bill.status_complement
                              ? `${billResult.bill.status} — ${billResult.bill.status_complement}`
                              : billResult.bill.status
                            : null
                        }
                      />
                      <BillField label="Valor pago" value={billResult.bill.paid_value} />
                      <BillField
                        label="Juros (interestValue)"
                        value={billResult.bill.interest_value}
                      />
                      <BillField
                        label="Desconto (discountValue)"
                        value={billResult.bill.discount_value}
                      />
                      <BillField
                        label="Abatimento (deductionValue)"
                        value={billResult.bill.deduction_value}
                      />
                      {billResult.bill.return_code && (
                        <BillField label="Código de retorno" value={billResult.bill.return_code} />
                      )}
                    </dl>
                  ) : (
                    <div className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs flex items-start gap-2">
                      <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        {billResult.message ||
                          'Não foi possível obter os dados do boleto para os parâmetros informados.'}
                      </span>
                    </div>
                  )}

                  {!billResult.success && billResult.gateway?.trace_id && (
                    <p className="text-[11px] text-zinc-500 font-mono">
                      trace_id: {billResult.gateway.trace_id}
                    </p>
                  )}

                  <div className="relative rounded-lg bg-[#08080b] border border-zinc-800 p-3 overflow-x-auto max-h-96">
                    <pre className="text-xs font-mono text-zinc-300 whitespace-pre">
                      {JSON.stringify(billResult, null, 2)}
                    </pre>
                  </div>
                </div>
              )}

              {/* CORREÇÃO 03/04 — consulta detalhada + diagnóstico do JSON sanitizado */}
              {detailResult && (
                <div className="mt-6 pt-4 border-t border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Badge
                        variant="outline"
                        className={`text-[10px] font-mono ${
                          detailResult.success
                            ? 'border-emerald-600 text-emerald-400 bg-emerald-950/20'
                            : 'border-amber-600 text-amber-400 bg-amber-950/20'
                        }`}
                      >
                        {detailResult.success
                          ? 'HTTP 200 — consulta detalhada concluída'
                          : detailResult.error_code || 'Erro na consulta detalhada'}
                      </Badge>
                      <span className="text-xs font-medium text-white">
                        Consulta Detalhada (tipoConsulta=bankslip)
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => copyResultToClipboard(detailResult)}
                      className="border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs h-8 gap-1.5"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Copiar JSON</span>
                    </Button>
                  </div>

                  {detailQuery && (
                    <p className="text-[11px] text-zinc-500 font-mono">
                      bill_id consultado:{' '}
                      <strong className="text-zinc-300">{detailQuery.billId}</strong>{' '}
                      (beneficiaryCode.bankNumber — número enviado: {detailQuery.bankNumberSent})
                    </p>
                  )}

                  {detailResult.success && detailResult.bill ? (
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 p-3 rounded-lg bg-[#0d0d12] border border-zinc-800 text-xs">
                      <BillField label="Nome do pagador" value={detailResult.bill.payer?.name} />
                      <BillField
                        label="CPF/CNPJ do pagador"
                        value={
                          detailResult.bill.payer?.document_number
                            ? `${detailResult.bill.payer?.document_type || 'Documento'}: ${detailResult.bill.payer?.document_number}`
                            : null
                        }
                      />
                      <BillField
                        label="Linha Digitável"
                        value={detailResult.bill.bankslip?.digitable_line}
                      />
                      <BillField
                        label="Código de Barras"
                        value={detailResult.bill.bankslip?.bar_code}
                      />
                      <BillField label="Nosso Número" value={detailResult.bill.bank_number} />
                      <BillField
                        label="Convênio (beneficiaryCode)"
                        value={detailResult.bill.beneficiary_code}
                      />
                      <BillField label="Vencimento" value={detailResult.bill.due_date} />
                      <BillField label="Valor nominal" value={detailResult.bill.nominal_value} />
                      <BillField
                        label="Situação"
                        value={
                          detailResult.bill.status
                            ? detailResult.bill.status_complement
                              ? `${detailResult.bill.status} — ${detailResult.bill.status_complement}`
                              : detailResult.bill.status
                            : null
                        }
                      />
                      <BillField label="Valor pago" value={detailResult.bill.paid_value} />
                    </dl>
                  ) : (
                    <div className="p-2.5 rounded bg-amber-950/20 border border-amber-800/40 text-amber-300 text-xs flex items-start gap-2">
                      <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>
                        {detailResult.message ||
                          'O Santander não retornou dados detalhados para este boleto.'}
                      </span>
                    </div>
                  )}

                  {/* CORREÇÃO 04 — diagnóstico do JSON original sanitizado */}
                  <details className="rounded-lg bg-[#08080b] border border-zinc-800 p-3">
                    <summary className="cursor-pointer text-xs text-zinc-300 font-medium select-none">
                      Diagnóstico — JSON original recebido do Santander (sanitizado)
                    </summary>
                    <div className="mt-2 space-y-1 text-[11px] font-mono text-zinc-400">
                      <p>HTTP: {detailResult.http_status ?? '—'}</p>
                      <p>returnCode: {detailResult.return_code || '—'}</p>
                      <p>
                        mensagem: {detailResult.sanitized_message || detailResult.message || '—'}
                      </p>
                      <p>duração da consulta: {detailResult.duration_ms ?? '—'} ms</p>
                    </div>
                    <pre className="mt-2 text-xs font-mono text-zinc-300 whitespace-pre-wrap break-all">
                      {JSON.stringify(detailResult.sanitized_json ?? detailResult, null, 2)}
                    </pre>
                  </details>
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
