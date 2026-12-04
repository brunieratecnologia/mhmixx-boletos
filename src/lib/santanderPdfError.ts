// src/lib/santanderPdfError.ts (v0.0.23)
// Extrai o corpo de erro do hook do PDF (502 com diagnóstico, 400 do BadRequestError)
// a partir do erro lançado pelo SDK do PocketBase. O SDK entrega o corpo JSON em
// `ClientResponseError.response` (não em `response.data`); aceitamos os dois formatos
// por segurança. Nunca devolve URL ou valor de SAS: só o que o hook já sanitizou.
import type { BillPdfResponse } from '@/services/santander'

function pick(candidate: unknown): Record<string, unknown> | null {
  if (!candidate || typeof candidate !== 'object') return null
  const obj = candidate as Record<string, unknown>
  const useful =
    typeof obj.message === 'string' ||
    (obj.gateway !== null && typeof obj.gateway === 'object') ||
    (obj.download !== null && typeof obj.download === 'object')
  return useful ? obj : null
}

/** Devolve o corpo de erro do PDF (message, gateway, download) ou null se não houver. */
export function extractBillPdfErrorBody(err: unknown): BillPdfResponse | null {
  if (!err || typeof err !== 'object' || !('response' in err)) return null
  const raw = (err as { response?: unknown }).response
  if (!raw || typeof raw !== 'object') return null
  const body = pick(raw) ?? pick((raw as Record<string, unknown>).data) ?? null
  if (!body) return null
  const message = typeof body.message === 'string' && body.message ? body.message : undefined
  const errorCode = typeof body.error_code === 'string' ? body.error_code : null
  return {
    ...(body as Partial<BillPdfResponse>),
    success: false,
    message,
    error_code: errorCode,
  } as BillPdfResponse
}
