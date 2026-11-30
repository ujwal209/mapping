import type { MigrationRun } from '../migrations-api'
import { apiRequest } from './client'

export interface ProjectItem {
  project_id: string
  tenant_id: string
  name: string
  description?: string
  owners?: string[]
  status?: string
  lifecycle_state?: string
  domain?: string
  methodology?: string
  source_ecosystem?: string
  target_ecosystem?: string
  estimated_volume?: string
  target_cutover_date?: string
  compliance_framework?: string
  data_classification?: string
  planned_waves?: number
  rehearsal_strategy?: string
  environments?: { environment_id?: string; name: string; status?: string }[]
  created_by?: string | null
  created_by_email?: string | null
  created_at?: string | number
  updated_at?: string | number
}

export interface ProjectMigrationActivity {
  recent: Pick<MigrationRun, 'run_id' | 'name' | 'state' | 'phase' | 'created_at' | 'rows_loaded' | 'rows_failed'>[]
  states: Partial<Record<MigrationRun['state'], number>>
}

export interface CreateProjectPayload {
  name: string
  description?: string | null
  owners?: string[]
  domain?: string | null
  methodology?: string | null
  source_ecosystem?: string | null
  target_ecosystem?: string | null
  estimated_volume?: string | null
  target_cutover_date?: string | null
  compliance_framework?: string | null
  data_classification?: string | null
  planned_waves?: number | null
  rehearsal_strategy?: string | null
}

export type ProjectUpdatePayload = Partial<CreateProjectPayload> & { lifecycle_state?: "ACTIVE" | "SUSPENDED" }
export type ProjectFilter = "CURRENT" | "ACTIVE" | "SUSPENDED" | "ARCHIVED"

const ACTIVE_PROJECT_KEY = 'ms_active_project_id'

export const activeProjectStorage = {
  get(): string | null {
    if (typeof window === 'undefined') return null
    const id = localStorage.getItem(ACTIVE_PROJECT_KEY)
    return id === 'proj-default' ? null : id
  },
  set(projectId: string) {
    if (typeof window === 'undefined') return
    const previous = localStorage.getItem(ACTIVE_PROJECT_KEY)
    localStorage.setItem(ACTIVE_PROJECT_KEY, projectId)
    if (previous !== projectId) void apiRequest('/workspace/project-switch', { method: 'POST', body: JSON.stringify({ project_id: projectId }) }).catch(() => undefined)
    window.dispatchEvent(
      new CustomEvent('ms:active-project-changed', { detail: projectId })
    )
  },
  clear() {
    if (typeof window === 'undefined') return
    localStorage.removeItem(ACTIVE_PROJECT_KEY)
    localStorage.removeItem('active_project_id')
    window.dispatchEvent(
      new CustomEvent('ms:active-project-changed', { detail: null })
    )
  },
}

export const projectsApi = {
  list(signal?: AbortSignal) {
    return apiRequest<ProjectItem[]>('/projects', { signal })
  },
  page(page: number, size: number, status: ProjectFilter, search: string, signal: AbortSignal) {
    const query = new URLSearchParams({ page: String(page), size: String(size), status, search })
    return apiRequest<{ items: ProjectItem[]; total: number }>(`/projects/page?${query}`, { signal })
  },
  get(projectId: string) {
    return apiRequest<ProjectItem>(`/projects/${projectId}`)
  },
  overview(projectId: string, signal: AbortSignal) {
    return apiRequest<{ connectors: number; sources: number; targets: number; ontologies: number }>(
      `/projects/${encodeURIComponent(projectId)}/overview`,
      { signal },
    )
  },
  migrationActivity(projectId: string, signal: AbortSignal) {
    return apiRequest<ProjectMigrationActivity>(`/projects/${encodeURIComponent(projectId)}/migration-activity`, { signal })
  },
  async update(projectId: string, payload: ProjectUpdatePayload) {
    const project = await apiRequest<ProjectItem>(`/projects/${encodeURIComponent(projectId)}`, {
      method: 'PATCH', body: JSON.stringify(payload),
    })
    window.dispatchEvent(new Event('ms:projects-changed'))
    return project
  },
  async remove(projectId: string, notify = true) {
    const project = await apiRequest<ProjectItem>(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
    if (notify) window.dispatchEvent(new Event('ms:projects-changed'))
    return project
  },
  async restore(projectId: string, notify = true) {
    const project = await apiRequest<ProjectItem>(`/projects/${encodeURIComponent(projectId)}/restore`, { method: 'POST' })
    if (notify) window.dispatchEvent(new Event('ms:projects-changed'))
    return project
  },
  create(payload: CreateProjectPayload) {
    return apiRequest<ProjectItem>('/projects', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },
}
