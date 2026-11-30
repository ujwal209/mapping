import { apiRequest } from '@/lib/api/client'

interface AuditEvent {
  event_id: string
  actor: string
  action: string
  object_ref: string
  correlation_id: string
  timestamp: number
  metadata: {
    source?: string
    method?: string
    status?: number
    streaming?: boolean
    project_id?: string
    state?: string
    phase?: string
    resources?: Record<string, string>
  }
}

export const auditApi = {
  page(params: URLSearchParams, signal: AbortSignal) {
    return apiRequest<{ items: AuditEvent[]; has_more: boolean }>(`/audit/events/page?${params}`, { signal })
  },
  signOut() {
    return apiRequest('/workspace/sign-out', { method: 'POST', keepalive: true, signal: AbortSignal.timeout(3000) })
  },
}
