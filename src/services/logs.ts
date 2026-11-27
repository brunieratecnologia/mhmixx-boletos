// src/services/logs.ts
import pb from '@/lib/pocketbase/client'

export interface IntegrationLogRecord {
  id: string
  service: 'santander' | 'sic' | 'maestro' | string
  operation: string
  environment: string
  status: 'success' | 'error' | 'warning' | 'info'
  http_status?: number
  duration_ms?: number
  summary: string
  details?: Record<string, unknown> | string
  error_message?: string
  user_email?: string
  created: string
  updated: string
}

export async function fetchIntegrationLogs(
  limit = 50,
  filter = '',
): Promise<IntegrationLogRecord[]> {
  try {
    const records = await pb
      .collection('integration_logs')
      .getList<IntegrationLogRecord>(1, limit, {
        sort: '-created',
        filter: filter || undefined,
      })
    return records.items
  } catch (err) {
    console.error('Erro ao buscar logs:', err)
    return []
  }
}

export async function clearOldLogs(): Promise<boolean> {
  // Purga técnica se solicitada pelo admin
  try {
    const records = await pb.collection('integration_logs').getList(1, 100, {
      sort: 'created',
    })
    for (const rec of records.items) {
      await pb.collection('integration_logs').delete(rec.id)
    }
    return true
  } catch {
    return false
  }
}
