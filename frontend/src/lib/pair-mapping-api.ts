import { authenticatedFetch, API_V1, authHeaders } from './api-config'

const API_BASE = API_V1

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await authenticatedFetch(`${API_BASE}${path}`, {
    ...init,
    headers: { ...authHeaders(), ...((init.headers as any) ?? {}) },
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    throw new Error(typeof body?.detail === 'string' ? body.detail : body?.error?.message || body?.message || `Request failed (${res.status})`)
  }
  return res.json()
}

export interface ColumnCandidate {
  source_column: string
  score: number
  confidence_pct: number
}

export interface ColumnRule {
  rule_id: string
  target_column: string
  target_datatype: string
  target_nullable: boolean
  target_primary_key?: boolean
  generation_keys?: string[]
  matched_source_column: string | null
  additional_source_columns?: string[]
  source_datatype: string | null
  confidence_score: number
  status: 'UNMATCHED' | 'MATCHED' | 'MANUAL_OVERRIDE'
  is_auto_mapped: boolean
  transformation_rule: string | null
  default_value: string | null
  rationale: string
  candidates: ColumnCandidate[]
  model_confidence?: number | null
  evidence_score?: number | null
  evidence?: string[]
  needs_review?: boolean
}

export interface PairBlock {
  pair_id: string
  source_table: string
  target_table: string
  source_dataset_id: string
  target_dataset_id: string
  confidence_score: number
  match_status: 'PENDING' | 'AI_RUN' | 'REVIEWED' | 'APPROVED'
  requires_masking: boolean
  depends_on: string[];
  rationale: string
  columns: ColumnRule[]
  mapping_issues?: { required_unmapped: string[]; unmapped_sources: string[]; needs_review: string[] }
  mapping_provenance?: { embedding_status?: string; batches?: Array<{ model?: string | null; targets: string[] }> }
}

export interface PairMappingSet {
  set_id: string
  project_id: string
  tenant_id: string
  table_mapping_set_id: string | null
  approved_tables_only?: boolean
  ontology_version_id: string | null
  source_system_id: string | null
  target_system_id: string | null
  name: string | null
  version_tag: string
  status: 'DRAFT' | 'APPROVED' | 'DEPRECATED'
  content_hash: string | null
  pairs: PairBlock[]
  created_at: number
  updated_at: number
}

export type BulkResolution = "integer_keys" | "uuid_keys" | "dismiss_optional"
export interface MappingValidation {
  findings: { pair_id: string; column: ColumnRule }[]
  candidates: { pair_id: string; target_column: string; action: BulkResolution }[]
}

export const pairMappingApi = {
  resolveBulk: (setId: string, action: BulkResolution, expected_updated_at: number, expected_count: number) =>
    req<{ mapping: PairMappingSet; updated: number }>(`/pair-mapping-sets/${encodeURIComponent(setId)}/bulk-resolution`, {
      method: 'POST',
      body: JSON.stringify({ action, expected_updated_at, expected_count }),
    }),
  keyChecks: (setId: string) => req<{ pair_id: string; column: ColumnRule }[]>(`/pair-mapping-sets/${encodeURIComponent(setId)}/key-checks`),
  validation: (setId: string) => req<MappingValidation>(`/pair-mapping-sets/${encodeURIComponent(setId)}/validation`),
  reopen: (setId: string) => req<PairMappingSet>(`/pair-mapping-sets/${encodeURIComponent(setId)}/reopen`, { method: 'POST' }),
  clearMasking: (setId: string, pairIds: string[], expectedUpdatedAt: number) => req<PairMappingSet>(
    `/pair-mapping-sets/${encodeURIComponent(setId)}/clear-masking`, {
      method: 'POST', body: JSON.stringify({ pair_ids: pairIds, expected_updated_at: expectedUpdatedAt }),
    },
  ),
  createFromTableSet: (
    projectId: string,
    body: {
      table_mapping_set_id: string
      approved_only?: boolean
      selected_pairs?: [string, string][]
      sync_set_id?: string
      ontology_version_id?: string
      name?: string
      version_tag?: string
    }
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets?project_id=${encodeURIComponent(projectId)}`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  list: (projectId: string, tableMappingSetId?: string) => {
    const qs = new URLSearchParams({ project_id: projectId })
    if (tableMappingSetId) qs.set('table_mapping_set_id', tableMappingSetId)
    return req<PairMappingSet[]>(`/pair-mapping-sets?${qs.toString()}`)
  },

  get: (setId: string) =>
    req<PairMappingSet>(`/pair-mapping-sets/${encodeURIComponent(setId)}`),

  savePairs: (
    setId: string,
    body: {
      pairs: any[]
      name?: string
      version_tag?: string
    }
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets/${encodeURIComponent(setId)}`,
      { method: 'PUT', body: JSON.stringify(body) }
    ),

  rename: (setId: string, name: string) =>
    req<PairMappingSet>(`/pair-mapping-sets/${encodeURIComponent(setId)}`, {
      method: 'PUT', body: JSON.stringify({ name }),
    }),

  delete: (setId: string) =>
    req<{ status: string; set_id: string }>(
      `/pair-mapping-sets/${encodeURIComponent(setId)}`,
      { method: 'DELETE' }
    ),

  runAiOnPair: (
    setId: string,
    pairId: string,
    body: {
      use_ai?: boolean
      model_name?: string
      api_keys?: string[]
      ontology_version_id?: string
      custom_instructions?: string
      batch_size?: number
      target_columns?: string[]
      confidence_threshold?: number
    } = {}
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets/${encodeURIComponent(
        setId
      )}/pairs/${encodeURIComponent(pairId)}/run-ai`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  runAiOnAll: (
    setId: string,
    body: {
      use_ai?: boolean
      model_name?: string
      api_keys?: string[]
      ontology_version_id?: string
      batch_size?: number
      confidence_threshold?: number
    } = {}
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets/${encodeURIComponent(setId)}/run-ai-all`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  reviewPair: (
    setId: string,
    pairId: string,
    body: {
      requires_masking?: boolean
      adjustments: Array<{
        target_column: string
        matched_source_column?: string | null
        additional_source_columns?: string[]
        transformation_rule?: string | null
        default_value?: string
        confidence_score?: number
        rationale?: string
      }>
      actor?: string
      comments?: string
    }
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets/${encodeURIComponent(
        setId
      )}/pairs/${encodeURIComponent(pairId)}/review`,
      { method: 'POST', body: JSON.stringify(body) }
    ),

  finalize: (
    setId: string,
    body: { actor?: string; comments?: string } = {}
  ) =>
    req<PairMappingSet>(
      `/pair-mapping-sets/${encodeURIComponent(setId)}/finalize`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
}
