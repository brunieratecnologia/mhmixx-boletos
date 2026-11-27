import React from 'react'
import {
  LayoutDashboard,
  Building2,
  Sliders,
  FileCode2,
  Lock,
  LogOut,
  Database,
  MessageSquare,
  Shield,
  Activity,
  User,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { useAuth } from '@/context/AuthContext'

export type TabKey = 'dashboard' | 'santander' | 'config' | 'logs'

interface NavigationProps {
  currentTab: TabKey
  onSelectTab: (tab: TabKey) => void
}

export default function AppSidebar({ currentTab, onSelectTab }: NavigationProps) {
  const { user, logout } = useAuth()

  return (
    <aside
      aria-label="Navegação Principal"
      className="w-64 shrink-0 border-r border-zinc-800 bg-[#0d0d11] flex flex-col justify-between min-h-screen"
    >
      <div>
        {/* Brand */}
        <div className="h-16 border-b border-zinc-800/80 px-5 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-lg bg-orange-600/15 border border-orange-500/30 flex items-center justify-center text-orange-500 shadow-[0_0_12px_rgba(249,115,22,0.2)]">
              <Shield className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <div className="text-sm font-bold text-white tracking-wide">
                MHMIXX <span className="text-orange-500">BOLETOS</span>
              </div>
              <div className="text-[10px] text-zinc-500 uppercase tracking-wider font-mono">
                Gestão Financeira e Cobrança • Sandbox
              </div>
            </div>
          </div>
        </div>

        {/* Navigation Section */}
        <div className="p-3 space-y-6">
          <div>
            <div className="px-3 mb-2 text-[11px] font-semibold text-zinc-500 uppercase tracking-wider">
              Painel Operacional
            </div>
            <nav className="space-y-1" aria-label="Menu Principal">
              <button
                type="button"
                onClick={() => onSelectTab('dashboard')}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors text-left ${
                  currentTab === 'dashboard'
                    ? 'bg-orange-600 text-white shadow-[0_0_15px_rgba(234,88,12,0.35)]'
                    : 'text-zinc-400 hover:text-white hover:bg-zinc-850 hover:bg-zinc-800/50'
                }`}
              >
                <LayoutDashboard className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Dashboard</span>
              </button>

              <button
                type="button"
                onClick={() => onSelectTab('santander')}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors text-left ${
                  currentTab === 'santander'
                    ? 'bg-orange-600 text-white shadow-[0_0_15px_rgba(234,88,12,0.35)]'
                    : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
                }`}
              >
                <Building2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Integrações Santander</span>
              </button>

              <button
                type="button"
                onClick={() => onSelectTab('config')}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors text-left ${
                  currentTab === 'config'
                    ? 'bg-orange-600 text-white shadow-[0_0_15px_rgba(234,88,12,0.35)]'
                    : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
                }`}
              >
                <Sliders className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Configurações</span>
              </button>

              <button
                type="button"
                onClick={() => onSelectTab('logs')}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-medium transition-colors text-left ${
                  currentTab === 'logs'
                    ? 'bg-orange-600 text-white shadow-[0_0_15px_rgba(234,88,12,0.35)]'
                    : 'text-zinc-400 hover:text-white hover:bg-zinc-800/50'
                }`}
              >
                <FileCode2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Logs de Integração</span>
              </button>
            </nav>
          </div>

          {/* Locked Integrations Section */}
          <div>
            <div className="px-3 mb-2 flex items-center justify-between text-[11px] font-semibold text-zinc-500 uppercase tracking-wider">
              <span>Fases Futuras</span>
              <span className="text-[10px] text-zinc-500 font-normal">v0.0.2+</span>
            </div>
            <div className="space-y-1.5" aria-label="Integrações Bloqueadas">
              {/* SIC Bloqueado */}
              <div
                className="w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-xs font-medium text-zinc-400 bg-zinc-900/30 border border-zinc-800/50 cursor-not-allowed select-none opacity-60"
                title="Integração SQL Server SIC (MHMIXX_DEPOSITO) bloqueada na v0.0.1"
              >
                <div className="flex items-center gap-2.5">
                  <Database className="h-4 w-4 text-zinc-400" aria-hidden="true" />
                  <span className="text-zinc-400">Integrações SIC</span>
                </div>
                <Badge
                  variant="outline"
                  className="text-[10px] bg-zinc-950 border-zinc-800 text-zinc-400 py-0 px-1.5 flex items-center gap-1"
                >
                  <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                  Bloqueado
                </Badge>
              </div>

              {/* Maestro Bloqueado */}
              <div
                className="w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-xs font-medium text-zinc-400 bg-zinc-900/30 border border-zinc-800/50 cursor-not-allowed select-none opacity-60"
                title="Integração Maestro / WhatsApp bloqueada na v0.0.1"
              >
                <div className="flex items-center gap-2.5">
                  <MessageSquare className="h-4 w-4 text-zinc-400" aria-hidden="true" />
                  <span className="text-zinc-400">Integrações Maestro</span>
                </div>
                <Badge
                  variant="outline"
                  className="text-[10px] bg-zinc-950 border-zinc-800 text-zinc-400 py-0 px-1.5 flex items-center gap-1"
                >
                  <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                  Bloqueado
                </Badge>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Footer / User info */}
      <div className="p-3 border-t border-zinc-800/80 bg-[#0a0a0d]">
        <div className="px-3 py-2 rounded-lg bg-zinc-900/60 border border-zinc-800/60 mb-2">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-full bg-orange-600/20 border border-orange-500/30 flex items-center justify-center text-orange-400 text-xs font-semibold">
              <User className="h-3.5 w-3.5" aria-hidden="true" />
            </div>
            <div className="truncate">
              <p className="text-xs font-medium text-white truncate">{user?.name || 'Admin'}</p>
              <p className="text-[10px] text-zinc-400 truncate">
                {user?.email || 'admin@mhmixx.com.br'}
              </p>
            </div>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={logout}
          className="w-full border-zinc-800 hover:bg-red-950/20 hover:border-red-800/50 hover:text-red-400 text-zinc-400 text-xs justify-start gap-2 h-9"
        >
          <LogOut className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Sair da Sessão</span>
        </Button>
      </div>
    </aside>
  )
}
