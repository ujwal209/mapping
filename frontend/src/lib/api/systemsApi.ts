import { apiRequest } from './client'

export interface SystemItem {
  system_id: string
  project_id: string
  name: string
  kind: 'SOURCE' | 'TARGET' | 'INTERMEDIATE' | string
  adapter_type: string
  connector_type: string
  classification: string
  purpose?: string
  environment: string
  created_at?: string | number
  config_summary?: Record<string, unknown>
}

export interface DiscoveredTableItem {
  name: string
  row_count: number
  column_count: number
  columns: { name: string; datatype: string; is_pk: string }[]
  sample_records: Record<string, unknown>[]
}

export interface PreConnectTestResponse {
  status: 'SUCCESS' | 'FAILED'
  latency_ms: number
  message: string
  warning?: string
  capabilities: string[]
  discovered_tables: DiscoveredTableItem[]
  masked_config: Record<string, unknown>
}

export interface PaginatedTablesResponse {
  system_id: string
  tables: { name: string; row_count: number; column_count: number }[]
  total: number
  offset: number
  limit: number
  query: string
}

export type SchemaCoverage = 'catalog' | 'openapi' | 'sqlite' | 'unavailable'

export interface SchemaConstraint {
  name?: string | null
  kind: string
  columns: string[]
  referenced_schema?: string | null
  referenced_table?: string | null
  referenced_columns?: (string | null)[]
  definition?: string | null
  validated?: boolean
  deferrable?: boolean
  initially_deferred?: boolean
  on_update?: string | null
  on_delete?: string | null
}

export interface SchemaColumn {
  name: string
  datatype: string
  is_pk: boolean
  nullable?: boolean | null
  default?: unknown
  identity?: string | null
  generated?: string | null
}

export interface SchemaGraphResponse {
  coverage: SchemaCoverage
  tables: { name: string; column_count: number }[]
  relationships: (SchemaConstraint & { table: string; referenced_table: string })[]
}

export interface TableSchemaResponse {
  system_id: string
  name: string
  row_count: number
  column_count: number
  columns: SchemaColumn[]
  constraints: SchemaConstraint[]
  coverage: SchemaCoverage
  definition?: string | null
}

export interface TablePreviewResponse {
  system_id: string
  table: string
  rows: Record<string, unknown>[]
  offset: number
  limit: number
  total: number | null
  has_more: boolean
  next_cursor?: string | null
  warning?: string | null
}

export const systemsApi = {
  list(projectId?: string) {
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : ''
    return apiRequest<SystemItem[]>(`/systems${query}`)
  },

  get(systemId: string) {
    return apiRequest<SystemItem>(`/systems/${systemId}`)
  },

  create(payload: {
    project_id?: string
    name: string
    kind: string
    connector_type: string
    adapter_type?: string
    classification?: string
    purpose?: string
    environment?: string
    connection_config?: Record<string, unknown>
    initial_tables?: {
      name: string
      columns?: { name: string; datatype: string; is_pk?: boolean }[]
      sample_records?: Record<string, unknown>[]
    }[]
  }) {
    return apiRequest<SystemItem>('/systems', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  update(
    systemId: string,
    payload: {
      name?: string
      kind?: string
      connector_type?: string
      adapter_type?: string
      classification?: string
      purpose?: string
      environment?: string
      connection_config?: Record<string, unknown>
      secret_ref?: string
    }
  ) {
    return apiRequest<SystemItem>(`/systems/${systemId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    })
  },

  delete(systemId: string) {
    return apiRequest<{ status: string; system_id: string }>(
      `/systems/${systemId}`,
      {
        method: 'DELETE',
      }
    )
  },

  testPreConnect(payload: {
    connector_type: string
    connection_config: Record<string, unknown>
    discover_tables?: boolean
    sample_tables?: boolean
  }) {
    return apiRequest<PreConnectTestResponse>('/systems/test-pre-connect', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25_000),
    })
  },

  ping(systemId: string, connectorType: string, overrides: Record<string, unknown> = {}) {
    return apiRequest<PreConnectTestResponse>(`/systems/${encodeURIComponent(systemId)}/ping`, {
      method: 'POST', signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({ connector_type: connectorType, connection_config: overrides }),
    })
  },

  previewPreConnectTable(payload: {
    connector_type: string
    connection_config: Record<string, unknown>
    table_name: string
    offset?: number
    limit?: number
  }) {
    return apiRequest<{
      table_name: string
      rows: Record<string, unknown>[]
      offset: number
      limit: number
      total: number | null
      has_more: boolean
      warning?: string | null
    }>('/systems/test-pre-connect/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  listTables(systemId: string, q = '', offset = 0, limit = 50, signal?: AbortSignal) {
    const params = new URLSearchParams({
      q,
      offset: String(offset),
      limit: String(limit),
    })
    return apiRequest<PaginatedTablesResponse>(
      `/systems/${systemId}/tables?${params.toString()}`, { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(25_000)]) }
    )
  },

  getSchemaGraph(systemId: string, signal?: AbortSignal) {
    return apiRequest<SchemaGraphResponse>(`/systems/${encodeURIComponent(systemId)}/schema-graph`, { signal })
  },

  getTableSchema(systemId: string, tableName: string, signal?: AbortSignal) {
    return apiRequest<TableSchemaResponse>(
      `/systems/${systemId}/tables/${encodeURIComponent(tableName)}`, { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(25_000)]) }
    )
  },

  previewTableRows(
    systemId: string,
    tableName: string,
    offset = 0,
    limit = 25,
    signal?: AbortSignal,
    cursor?: string,
  ) {
    const params = new URLSearchParams({
      offset: String(offset),
      limit: String(limit),
      include_total: 'false',
    })
    if (cursor) params.set('cursor', cursor)
    return apiRequest<TablePreviewResponse>(
      `/systems/${systemId}/tables/${encodeURIComponent(tableName)}/preview?${params.toString()}`, { signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(25_000)]) }
    )
  },
}
