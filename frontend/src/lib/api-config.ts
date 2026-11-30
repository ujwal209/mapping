import { API_BASE_URL, getAuthHeaders } from './api/client'
import { activeProjectStorage } from './api/projectsApi'

export const API_V1 = API_BASE_URL

export function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    ...getAuthHeaders(),
    ...(extra || {}),
  }
}

export function resolveProjectId(urlParam?: string | null): string {
  const requested = urlParam?.trim()
  if (requested && requested !== 'proj-default') return requested
  return activeProjectStorage.get() ?? ''
}

export { authenticatedFetch } from './api/client'
