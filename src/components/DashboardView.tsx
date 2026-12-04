import React, { useEffect, useState } from 'react'
import {
  Activity,
  ShieldCheck,
  AlertTriangle,
  Clock,
  KeyRound,
  ArrowRight,
  Server,
  Lock,
  RefreshCw,
  FileText,
  CheckCircle2,
  XCircle,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { getSantanderStatus, SantanderStatusResponse } from '@/services/santander'
import { fetchIntegrationLogs, IntegrationLogRecord } from '@/services/logs'
import { TabKey } from '@/components/Sidebar'
import { toast } from 'sonner'

interface DashboardViewProps {
  onNavigate: (tab: TabKey) => void
}

export default function DashboardView({ onNavigate }: DashboardViewProps) {
  const [statusData, setStatusData] = useState<SantanderStatusResponse | null>(null)
  const [recentLogs, setRecentLogs] = useState<IntegrationLogRecord[]>([])
  const [loading, setLoading] = useState(true)

  async function loadData() {
    setLoading(true)
    try {
      const [st, logs] = await Promise.all([
        getSantanderStatus('production'),
        fetchIntegrationLogs(5),
      ])
      setStatusData(st)
      setRecentLogs(logs)
    } catch (err) {
      console.error(err)
      toast.error('Não foi possível carregar os dados do dashboard.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadData()
  }, [])

  const config = statusData?.config
  const hasValidToken = config?.has_valid_token
  const tokenExpiresAt = config?.token_expires_at
  const activeEnv = statusData?.environment || config?.environment || 'production'

  const formatExpires = (dateStr?: string | null) => {
    if (!dateStr) return 'Nenhum token ativo'
    try {
      const date = new Date(dateStr)
      const now = new Date()
      const diffMin = Math.round((date.getTime() - now.getTime()) / 60000)
      if (diffMin <= 0)
        return (
          'Expirado (' + date.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' }) + ')'
        )
      return `${diffMin} min restantes (até ${date.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })})`
    } catch {
      return dateStr
    }
  }

  return (
    <div className="space-y-6">
      {/* Page Title & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            Dashboard Geral
            <Badge className="bg-orange-600/20 text-orange-400 border border-orange-500/30 font-mono text-xs">
              MHMIXX BOLETOS v0.0.14
            </Badge>
          </h1>
          <p className="text-xs text-zinc-400 mt-1">
            Status operacional do gateway Santander (Produção padrão) e visão de segurança.
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={loadData}
          disabled={loading}
          className="border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs gap-2 self-start sm:self-auto"
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>Atualizar Status</span>
        </Button>
      </div>

      {/* Status KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Card 1: Santander Connection Status */}
        <Card className="bg-[#121217] border-zinc-800 shadow-md">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Conexão Santander</span>
              <Server className="h-4 w-4 text-orange-500" aria-hidden="true" />
            </div>
            <CardTitle className="text-xl font-bold text-white flex items-center gap-2">
              {config?.last_connection_status === 'success' ? (
                <>
                  <CheckCircle2 className="h-5 w-5 text-emerald-400" aria-hidden="true" />
                  <span className="text-emerald-400">Conectado</span>
                </>
              ) : config?.last_connection_status === 'error' ? (
                <>
                  <XCircle className="h-5 w-5 text-red-400" aria-hidden="true" />
                  <span className="text-red-400">Falha / Pendente</span>
                </>
              ) : (
                <>
                  <Activity className="h-5 w-5 text-amber-400" aria-hidden="true" />
                  <span className="text-amber-300">Não Testado</span>
                </>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-zinc-400 line-clamp-2">
              {config?.last_connection_message || 'Aguardando teste de conexão ou credenciais.'}
            </p>
            <div className="flex items-center justify-between pt-1 border-t border-zinc-800/80 text-[11px]">
              <span className="text-zinc-500">Ambiente:</span>
              <Badge
                variant="outline"
                className={
                  activeEnv === 'production'
                    ? 'border-red-500/40 text-red-400 bg-red-950/20 text-[10px] uppercase font-mono'
                    : 'border-orange-500/40 text-orange-400 bg-orange-950/20 text-[10px] uppercase font-mono'
                }
              >
                {activeEnv === 'production'
                  ? 'Produção (via Gateway mTLS)'
                  : 'Sandbox (via Gateway mTLS)'}
              </Badge>
            </div>
          </CardContent>
        </Card>

        {/* Card 2: Token Validity */}
        <Card className="bg-[#121217] border-zinc-800 shadow-md">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Access Token OAuth</span>
              <KeyRound className="h-4 w-4 text-orange-500" aria-hidden="true" />
            </div>
            <CardTitle className="text-xl font-bold text-white flex items-center gap-2">
              {hasValidToken ? (
                <>
                  <ShieldCheck className="h-5 w-5 text-emerald-400" aria-hidden="true" />
                  <span className="text-emerald-400">Token Válido</span>
                </>
              ) : (
                <>
                  <Clock className="h-5 w-5 text-zinc-500" aria-hidden="true" />
                  <span className="text-zinc-400">Sem Token Ativo</span>
                </>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-zinc-400">
              Validade: <strong className="text-zinc-200">{formatExpires(tokenExpiresAt)}</strong>
            </p>
            <div className="flex items-center justify-between pt-1 border-t border-zinc-800/80 text-[11px]">
              <span className="text-zinc-500">Cofre de Segredos:</span>
              <span
                className={
                  statusData?.backend_secrets?.client_secret_present
                    ? 'text-emerald-400 font-medium'
                    : 'text-amber-400'
                }
              >
                {statusData?.backend_secrets?.client_secret_present
                  ? 'Secret Configurado'
                  : 'Secret Ausente'}
              </span>
            </div>
          </CardContent>
        </Card>

        {/* Card 3: Security & Production Guard */}
        <Card className="bg-[#121217] border-zinc-800 shadow-md">
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-400">Políticas de Segurança</span>
              <Lock className="h-4 w-4 text-orange-500" aria-hidden="true" />
            </div>
            <CardTitle className="text-xl font-bold text-white flex items-center gap-2">
              <span className="text-orange-400">v0.0.13 Protegida</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <p className="text-xs text-zinc-400">
              Consulta de boletos liberada; emissão, alteração, cancelamento, baixa e pagamento
              seguem bloqueados por conformidade.
            </p>
            <div className="flex items-center justify-between pt-1 border-t border-zinc-800/80 text-[11px]">
              <span className="text-zinc-500">mTLS Handshake:</span>
              <Badge variant="outline" className="border-zinc-700 text-zinc-300 text-[10px]">
                Cloudflare Gateway mTLS
              </Badge>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Quick Action Banner */}
      <div className="p-4 rounded-xl bg-gradient-to-r from-orange-950/30 via-zinc-900 to-[#121217] border border-orange-500/20 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <Server className="h-4 w-4 text-orange-500" aria-hidden="true" />
            Gerenciamento Santander {activeEnv === 'production' ? 'Produção' : 'Sandbox'}
          </div>
          <p className="text-xs text-zinc-400 max-w-xl">
            Configure os parâmetros do ambiente ativo, solicite novo Access Token OAuth 2.0 e
            execute consultas unitárias de boletos via gateway Cloudflare mTLS.
          </p>
        </div>
        <Button
          type="button"
          onClick={() => onNavigate('santander')}
          className="bg-orange-600 hover:bg-orange-500 text-white text-xs font-medium px-4 h-9 shrink-0 gap-2 shadow-[0_0_15px_rgba(234,88,12,0.3)]"
        >
          <span>Abrir Integrações Santander</span>
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>

      {/* Technical Recent Logs */}
      <Card className="bg-[#121217] border-zinc-800 shadow-md">
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <div>
            <CardTitle className="text-base font-semibold text-white flex items-center gap-2">
              <FileText className="h-4 w-4 text-orange-500" aria-hidden="true" />
              Histórico Técnico Recente
            </CardTitle>
            <CardDescription className="text-xs text-zinc-400">
              Últimas operações de integração registradas sem exposição de segredos ou tokens
            </CardDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onNavigate('logs')}
            className="text-xs text-orange-400 hover:text-orange-300 hover:bg-orange-950/20"
          >
            Ver todos os logs →
          </Button>
        </CardHeader>
        <CardContent>
          {recentLogs.length === 0 ? (
            <div className="text-center py-8 text-zinc-500 text-xs">
              Nenhum log registrado ainda. Realize um teste de conexão ou solicitação de token.
            </div>
          ) : (
            <div className="space-y-2">
              {recentLogs.map((log) => (
                <div
                  key={log.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between p-3 rounded-lg bg-zinc-900/60 border border-zinc-800/80 gap-2 text-xs"
                >
                  <div className="flex items-start sm:items-center gap-3">
                    <Badge
                      variant="outline"
                      className={`text-[10px] uppercase font-mono px-2 py-0.5 shrink-0 ${
                        log.status === 'success'
                          ? 'border-emerald-600/40 text-emerald-400 bg-emerald-950/20'
                          : log.status === 'error'
                            ? 'border-red-600/40 text-red-400 bg-red-950/20'
                            : log.status === 'warning'
                              ? 'border-amber-600/40 text-amber-400 bg-amber-950/20'
                              : 'border-zinc-700 text-zinc-300 bg-zinc-800/40'
                      }`}
                    >
                      {log.status}
                    </Badge>
                    <div>
                      <div className="font-medium text-zinc-200">{log.summary}</div>
                      <div className="text-[11px] text-zinc-500 font-mono">
                        Operação: <span className="text-zinc-400">{log.operation}</span> • Serviço:{' '}
                        <span className="text-zinc-400">{log.service}</span>
                        {log.duration_ms !== undefined &&
                          log.duration_ms > 0 &&
                          ` • ${log.duration_ms}ms`}
                      </div>
                    </div>
                  </div>

                  <div className="text-[11px] text-zinc-500 shrink-0 font-mono sm:text-right">
                    {new Date(log.created).toLocaleString('pt-BR', {
                      timeZone: 'America/Sao_Paulo',
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
