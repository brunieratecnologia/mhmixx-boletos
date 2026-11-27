import React, { useState } from 'react'
import { useAuth } from '@/context/AuthContext'
import LoginPage from './Login'
import AppSidebar, { TabKey } from '@/components/Sidebar'
import DashboardView from '@/components/DashboardView'
import SantanderView from '@/components/SantanderView'
import ConfigView from '@/components/ConfigView'
import LogsView from '@/components/LogsView'
import { Loader2 } from 'lucide-react'

export default function IndexPage() {
  const { isLoggedIn, isLoading } = useAuth()
  const [currentTab, setCurrentTab] = useState<TabKey>('dashboard')

  if (isLoading) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-[#0a0a0c] text-orange-500">
        <div className="flex flex-col items-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin" aria-hidden="true" />
          <span className="text-xs text-zinc-400 font-mono">Carregando MHMIXX CONNECT...</span>
        </div>
      </div>
    )
  }

  if (!isLoggedIn) {
    return <LoginPage />
  }

  return (
    <div className="min-h-dvh flex bg-[#0a0a0c] text-white">
      {/* Sidebar de navegação com itens SIC e Maestro bloqueados */}
      <AppSidebar currentTab={currentTab} onSelectTab={setCurrentTab} />

      {/* Main Content Area */}
      <main className="flex-1 min-w-0 p-6 lg:p-8 overflow-y-auto max-h-screen">
        <div className="max-w-6xl mx-auto">
          {currentTab === 'dashboard' && <DashboardView onNavigate={setCurrentTab} />}
          {currentTab === 'santander' && <SantanderView />}
          {currentTab === 'config' && <ConfigView />}
          {currentTab === 'logs' && <LogsView />}
        </div>
      </main>
    </div>
  )
}
