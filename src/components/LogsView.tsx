import React, { useState, useEffect } from 'react'
import {
  FileCode2,
  Filter,
  RefreshCw,
  Search,
  ShieldCheck,
  AlertTriangle,
  Info,
  CheckCircle2,
  XCircle,
  Clock,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { fetchIntegrationLogs, IntegrationLogRecord } from '@/services/logs'
import { toast } from 'sonner'

export default function LogsView() {
  const [logs, setLogs] = useState<IntegrationLogRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null)

  async function loadLogs() {
    setLoading(true)
    try {
      let filter = ''
      if (statusFilter !== 'all') {
        filter = `status = '${statusFilter}'`
      }
      const data = await fetchIntegrationLogs(100, filter)
      setLogs(data)
    } catch {
      toast.error('Erro ao carregar logs técnicos.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadLogs()
  }, [statusFilter])

  const filteredLogs = logs.filter((log) => {
    if (!searchQuery) return true
    const q = searchQuery.toLowerCase()
    return (
      log.summary.toLowerCase().includes(q) ||
      log.operation.toLowerCase().includes(q) ||
      log.service.toLowerCase().includes(q) ||
      (log.error_message && log.error_message.toLowerCase().includes(q))
    )
  })

  const toggleExpand = (id: string) => {
    setExpandedLogId(expandedLogId === id ? null : id)
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-zinc-800">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <FileCode2 className="h-6 w-6 text-orange-500" aria-hidden="true" />
            Logs de Integração
          </h1>
          <p className="text-xs text-zinc-400 mt-1">
            Histórico técnico auditável das operações com a API Santander Sandbox — estritamente
            sanitizado.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={loadLogs}
            disabled={loading}
            className="border-zinc-800 text-zinc-300 hover:text-white hover:bg-zinc-800 text-xs gap-2"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Atualizar Logs</span>
          </Button>
        </div>
      </div>

      {/* Security notice */}
      <div className="p-3 rounded-lg bg-orange-950/20 border border-orange-500/20 text-xs text-zinc-300 flex items-center gap-2.5">
        <ShieldCheck className="h-4 w-4 text-orange-400 shrink-0" aria-hidden="true" />
        <span>
          <strong>Garantia de Sanitização:</strong> Nenhum token de acesso, client_secret,
          certificado ou credencial privada é armazenado nesta coleção. Todos os payloads passam por
          sanitização automática no backend antes do registro.
        </span>
      </div>

      {/* Filters Bar */}
      <Card className="bg-[#121217] border-zinc-800">
        <CardContent className="p-3">
          <div className="flex flex-col sm:flex-row items-center gap-3">
            <div className="relative w-full sm:w-80">
              <Search
                className="absolute left-3 top-2.5 h-3.5 w-3.5 text-zinc-500"
                aria-hidden="true"
              />
              <Input
                placeholder="Buscar por operação, resumo ou erro..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 h-9 bg-[#181820] border-zinc-700/80 text-xs text-white placeholder:text-zinc-600 focus-visible:ring-orange-500"
              />
            </div>

            <div className="w-full sm:w-48">
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="h-9 bg-[#181820] border-zinc-700/80 text-xs text-zinc-200">
                  <SelectValue placeholder="Filtrar por Status" />
                </SelectTrigger>
                <SelectContent className="bg-[#181820] border-zinc-800 text-xs text-zinc-200">
                  <SelectItem value="all">Todos os Status</SelectItem>
                  <SelectItem value="success">Sucesso</SelectItem>
                  <SelectItem value="error">Erros</SelectItem>
                  <SelectItem value="warning">Alertas / HTTP</SelectItem>
                  <SelectItem value="info">Informativo</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="text-xs text-zinc-500 ml-auto">
              Total exibido:{' '}
              <strong className="text-zinc-300 font-mono">{filteredLogs.length}</strong> eventos
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Logs Table / List */}
      <div className="space-y-2">
        {filteredLogs.length === 0 ? (
          <Card className="bg-[#121217] border-zinc-800 p-8 text-center text-xs text-zinc-500">
            Nenhum registro de log encontrado para os filtros selecionados.
          </Card>
        ) : (
          filteredLogs.map((log) => {
            const isExpanded = expandedLogId === log.id
            let parsedDetails: unknown = null
            if (log.details) {
              if (typeof log.details === 'string') {
                try {
                  parsedDetails = JSON.parse(log.details)
                } catch {
                  parsedDetails = log.details
                }
              } else {
                parsedDetails = log.details
              }
            }

            return (
              <Card
                key={log.id}
                className="bg-[#121217] border-zinc-800/90 shadow-sm overflow-hidden transition-colors hover:border-zinc-700"
              >
                <button
                  type="button"
                  className="w-full text-left p-3 sm:px-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer hover:bg-zinc-900/40 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-orange-500"
                  onClick={() => toggleExpand(log.id)}
                  aria-expanded={isExpanded}
                  aria-label={`Ver detalhes do log: ${log.summary}`}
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
                      <div className="text-xs font-semibold text-zinc-200">{log.summary}</div>
                      <div className="text-[11px] text-zinc-500 font-mono mt-0.5 flex flex-wrap items-center gap-x-2">
                        <span>
                          Op: <strong className="text-zinc-400">{log.operation}</strong>
                        </span>
                        <span>•</span>
                        <span>
                          Serviço: <strong className="text-zinc-400">{log.service}</strong>
                        </span>
                        <span>•</span>
                        <span>
                          Ambiente: <strong className="text-orange-400">{log.environment}</strong>
                        </span>
                        {log.http_status !== undefined && log.http_status > 0 && (
                          <>
                            <span>•</span>
                            <span>
                              HTTP: <strong className="text-zinc-300">{log.http_status}</strong>
                            </span>
                          </>
                        )}
                        {log.duration_ms !== undefined && log.duration_ms > 0 && (
                          <>
                            <span>•</span>
                            <span>{log.duration_ms} ms</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 sm:self-center">
                    <div className="text-[11px] text-zinc-500 font-mono">
                      {new Date(log.created).toLocaleString('pt-BR')}
                    </div>
                    <div className="h-7 w-7 flex items-center justify-center text-zinc-400">
                      {isExpanded ? (
                        <ChevronUp className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <ChevronDown className="h-4 w-4" aria-hidden="true" />
                      )}
                    </div>
                  </div>
                </button>

                {isExpanded && (
                  <div className="px-4 pb-4 pt-1 border-t border-zinc-800/80 bg-[#0a0a0d] space-y-2 text-xs">
                    {log.error_message && (
                      <div className="p-2.5 rounded bg-red-950/30 border border-red-900/50 text-red-300 text-xs">
                        <strong>Mensagem de Erro:</strong> {log.error_message}
                      </div>
                    )}

                    <div className="text-zinc-400">
                      <strong>Usuário Solicitante:</strong>{' '}
                      <span className="font-mono text-zinc-300">{log.user_email || 'admin'}</span>
                    </div>

                    {parsedDetails ? (
                      <div className="space-y-1">
                        <div className="text-zinc-400 text-[11px] font-medium">
                          Detalhes Sanitizados:
                        </div>
                        <pre className="p-2.5 rounded bg-[#050508] border border-zinc-800 font-mono text-[11px] text-zinc-300 overflow-x-auto max-h-60">
                          {JSON.stringify(parsedDetails, null, 2)}
                        </pre>
                      </div>
                    ) : (
                      <div className="text-zinc-600 text-[11px]">
                        Sem detalhes técnicos adicionais anexados.
                      </div>
                    )}
                  </div>
                )}
              </Card>
            )
          })
        )}
      </div>
    </div>
  )
}
