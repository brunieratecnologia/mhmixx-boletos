import React, { useState, useEffect } from 'react'
import {
  Sliders,
  Shield,
  Lock,
  Server,
  AlertTriangle,
  CheckCircle2,
  Database,
  ExternalLink,
  RefreshCw,
} from 'lucide-react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CardFooter,
} from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { getSantanderStatus, SantanderStatusResponse } from '@/services/santander'
import { toast } from 'sonner'

export default function ConfigView() {
  const [status, setStatus] = useState<SantanderStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)

  async function load() {
    setLoading(true)
    try {
      const data = await getSantanderStatus()
      setStatus(data)
    } catch {
      toast.error('Erro ao carregar configurações.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <Sliders className="h-6 w-6 text-orange-500" aria-hidden="true" />
            Configurações do Sistema
          </h1>
          <p className="text-xs text-zinc-400 mt-1">
            Visão consolidada do ambiente ativo, políticas de segurança e parametrizações salvas.
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={load}
          disabled={loading}
          className="border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs gap-2 self-start sm:self-auto"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Recarregar</span>
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Ambiente Ativo */}
        <Card className="bg-[#121217] border-zinc-800 shadow-md">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
                <Server className="h-4 w-4 text-orange-500" aria-hidden="true" />
                Ambiente de Conexão Santander
              </CardTitle>
              <Badge className="bg-orange-600/20 text-orange-400 border border-orange-500/30 text-xs font-mono">
                SANDBOX OBRIGATÓRIO
              </Badge>
            </div>
            <CardDescription className="text-xs text-zinc-400">
              O ambiente de integração define os endpoints e certificados utilizados.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div className="p-3 rounded-lg bg-zinc-900/60 border border-zinc-800 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Ambiente Operacional:</span>
                <span className="font-semibold text-emerald-400 flex items-center gap-1.5">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Sandbox (Ativo)
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Host de Autenticação:</span>
                <span className="font-mono text-[11px] text-zinc-300">
                  trust-sandbox.api.santander.com.br
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Host de Boletos:</span>
                <span className="font-mono text-[11px] text-zinc-300">
                  trust-sandbox.api.santander.com.br
                </span>
              </div>
            </div>

            {/* Produção Bloqueada */}
            <div className="p-3.5 rounded-lg bg-red-950/20 border border-red-900/40 text-red-200 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-red-300">
                <Lock className="h-4 w-4 text-red-400" aria-hidden="true" />
                <span>Ambiente de Produção Santander — BLOQUEADO</span>
              </div>
              <p className="text-[11px] text-zinc-400">
                Na versão 0.0.1, a conta e chaves de produção estão rigorosamente desabilitadas no
                backend e no frontend por política de conformidade e segurança. Nenhuma transação
                com valor financeiro real pode ser emitida ou consultada nesta versão.
              </p>
              <div className="flex items-center gap-2 pt-1">
                <Badge
                  variant="outline"
                  className="border-red-800 text-red-400 bg-red-950/40 text-[10px]"
                >
                  Bloqueado por Política
                </Badge>
                <Badge variant="outline" className="border-zinc-800 text-zinc-400 text-[10px]">
                  Fase Futura sob Aval Expresso
                </Badge>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Dados Salvos no Banco */}
        <Card className="bg-[#121217] border-zinc-800 shadow-md">
          <CardHeader>
            <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
              <Database className="h-4 w-4 text-orange-500" aria-hidden="true" />
              Parâmetros Salvos no Banco de Dados
            </CardTitle>
            <CardDescription className="text-xs text-zinc-400">
              Registros não-sigilosos persistidos na coleção{' '}
              <code className="text-orange-400 font-mono">santander_configs</code> do Skip Cloud.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div className="space-y-2">
              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Identificação:</span>
                <span className="text-white font-medium">
                  {status?.config?.name || 'Santander Sandbox Padrão'}
                </span>
              </div>

              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Client ID:</span>
                <span className="font-mono text-zinc-200 text-[11px]">
                  {status?.config?.client_id || (
                    <span className="text-zinc-500">Não configurado</span>
                  )}
                </span>
              </div>

              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Código do Convênio:</span>
                <span className="font-mono text-zinc-200 text-[11px]">
                  {status?.config?.beneficiary_code || (
                    <span className="text-zinc-500">Não configurado</span>
                  )}
                </span>
              </div>

              <div className="flex justify-between py-1.5 border-b border-zinc-800">
                <span className="text-zinc-400">Situação da Integração:</span>
                <Badge
                  variant="outline"
                  className="border-emerald-800 text-emerald-400 bg-emerald-950/20 text-[10px]"
                >
                  Ativa (Sandbox)
                </Badge>
              </div>

              <div className="flex justify-between py-1.5">
                <span className="text-zinc-400">Validade do Token Salvo:</span>
                <span className="font-mono text-zinc-300 text-[11px]">
                  {status?.config?.token_expires_at
                    ? new Date(status.config.token_expires_at).toLocaleString('pt-BR')
                    : 'Sem token ativo'}
                </span>
              </div>
            </div>

            <div className="p-3 rounded-lg bg-zinc-900/60 border border-zinc-800 text-zinc-400 text-[11px]">
              <div className="font-medium text-zinc-300 mb-1 flex items-center gap-1.5">
                <Shield className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                Segurança dos Dados
              </div>
              Nenhum dado sigiloso (como o Client Secret ou chaves criptográficas do certificado) é
              gravado nas coleções visíveis. As credenciais privadas residem exclusivamente nas
              variáveis seguras do ambiente de backend.
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Regras Arquiteturais e Futuras */}
      <Card className="bg-[#121217] border-zinc-800 shadow-md">
        <CardHeader>
          <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
            <Lock className="h-4 w-4 text-orange-500" aria-hidden="true" />
            Módulos Bloqueados nesta Versão (v0.0.1)
          </CardTitle>
          <CardDescription className="text-xs text-zinc-400">
            Itens arquiteturalmente preparados para etapas futuras, mantidos estritamente
            desabilitados.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
            <div className="p-3 rounded-lg bg-zinc-900/40 border border-zinc-800 space-y-1.5 opacity-80">
              <div className="flex items-center justify-between font-semibold text-zinc-300">
                <span>SIC (MHMIXX_DEPOSITO)</span>
                <Badge variant="outline" className="text-[10px] border-zinc-700 text-zinc-500">
                  Bloqueado
                </Badge>
              </div>
              <p className="text-[11px] text-zinc-500">
                Conexão ao SQL Server local do SIC para leitura de pedidos, faturas e clientes. Não
                implementado na v0.0.1.
              </p>
            </div>

            <div className="p-3 rounded-lg bg-zinc-900/40 border border-zinc-800 space-y-1.5 opacity-80">
              <div className="flex items-center justify-between font-semibold text-zinc-300">
                <span>Integração Maestro</span>
                <Badge variant="outline" className="text-[10px] border-zinc-700 text-zinc-500">
                  Bloqueado
                </Badge>
              </div>
              <p className="text-[11px] text-zinc-500">
                Agente de IA e disparo de notificações por WhatsApp. Não ativo na v0.0.1.
              </p>
            </div>

            <div className="p-3 rounded-lg bg-zinc-900/40 border border-zinc-800 space-y-1.5 opacity-80">
              <div className="flex items-center justify-between font-semibold text-zinc-300">
                <span>Cobrança Automatizada</span>
                <Badge variant="outline" className="text-[10px] border-zinc-700 text-zinc-500">
                  Bloqueado
                </Badge>
              </div>
              <p className="text-[11px] text-zinc-500">
                Cálculo de juros, segunda via de PDF, emissão e baixa de boletos. Fora do escopo da
                v0.0.1.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
