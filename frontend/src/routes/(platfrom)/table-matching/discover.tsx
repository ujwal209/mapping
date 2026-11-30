import { CustomSelect } from '@/components/CustomSelect'
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  AlertTriangle,
  Search,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { authenticatedFetch, API_V1, authHeaders, resolveProjectId } from '../../../lib/api-config'

const API_BASE = API_V1

const DEFAULT_MIN_CONFIDENCE = 0.5
const MIN_ALLOWED_CONFIDENCE = 0.3
const MAX_ALLOWED_CONFIDENCE = 0.95
const CONFIDENCE_STEP = 0.05
const DROPDOWN_PAGE_SIZE = 10

interface SystemOption {
  system_id: string
  name: string
  kind: string
  connector_type?: string
}

interface OntologyOption {
  ontology_version_id: string
  name: string
  version_tag: string
  domain?: string
}

function formatConfidence(v: number): string {
  return `${(v * 100).toFixed(0)}%`
}

export const Route = createFileRoute('/(platfrom)/table-matching/discover')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string } => ({
    project_id:
      typeof search.project_id === 'string' && search.project_id.trim()
        ? search.project_id
        : undefined,
  }),
  component: DiscoverSchemaMappingPage,
})

function DiscoverSchemaMappingPage() {
  const navigate = useNavigate()
  const { project_id } = Route.useSearch()
  const projectId = resolveProjectId(project_id)

  const [name, setName] = useState('')
  const [versionTag, setVersionTag] = useState('1.0.0')
  const [sourceSystemId, setSourceSystemId] = useState('')
  const [targetSystemId, setTargetSystemId] = useState('')
  const [ontologyVersionId, setOntologyVersionId] = useState('')
  const [customInstructions, setCustomInstructions] = useState('')
  const [useAi, setUseAi] = useState(true)
  const [tableBatchSize, setTableBatchSize] = useState('6')
  const [minConfidence, setMinConfidence] = useState(DEFAULT_MIN_CONFIDENCE)

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [completedSet, setCompletedSet] = useState('')
  const [activity, setActivity] = useState<{ message: string; fields?: { source: string; target: string; confidence: number; reason: string }[] }[]>([])
  const [streamingStatus, setStreamingStatus] = useState<string>('')
  const [streamingProgress, setStreamingProgress] = useState<number>(0)
  const [streamedPairs, setStreamedPairs] = useState<
    Array<{
      source_table: string
      target_table: string
      confidence_score: number
      rationale?: string
    }>
  >([])

  const canSubmit =
    !submitting &&
    name.trim().length > 0 &&
    !!sourceSystemId &&
    !!targetSystemId &&
    sourceSystemId !== targetSystemId

  const submit = async () => {
    if (!name.trim()) {
      setError('Enter a name for this schema mapping set.')
      return
    }
    if (!sourceSystemId || !targetSystemId) {
      setError('Select both a source system and a target system.')
      return
    }
    if (sourceSystemId === targetSystemId) {
      setError('Source and target systems must be different.')
      return
    }

    setSubmitting(true)
    setError(null)
    setStreamingProgress(5)
    setStreamingStatus('Initializing schema alignment agent…')
    setStreamedPairs([])
    setActivity([])
    setCompletedSet('')

    const payload = {
      source_system_id: sourceSystemId,
      target_system_id: targetSystemId,
      name: name.trim(),
      version_tag: versionTag.trim() || '1.0.0',
      ontology_version_id: ontologyVersionId || null,
      custom_instructions: customInstructions.trim() || null,
      use_ai: useAi,
      batch_size: Number(tableBatchSize),
      min_confidence: minConfidence,
    }

    try {
      let res: Response | null = null
      try {
        res = await authenticatedFetch(
          `${API_BASE}/mapping-sets/${encodeURIComponent(
            projectId
          )}/table-pairs/propose/stream`,
          {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify(payload),
          }
        )
      } catch (streamErr) {
        console.warn('Stream fetch failed, falling back to direct endpoint:', streamErr)
      }

      if (!res || !res.ok) {
        if (useAi) throw new Error('Live AI matching could not start. Please retry.')
        const fallbackRes = await authenticatedFetch(
          `${API_BASE}/mapping-sets/${encodeURIComponent(
            projectId
          )}/table-pairs/propose`,
          {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify(payload),
          }
        )
        if (!fallbackRes.ok) {
          const body = await fallbackRes.json().catch(() => ({}))
          throw new Error(
            body?.detail || `Discovery failed (${fallbackRes.status})`
          )
        }
        const data = await fallbackRes.json()
        toast.success('Schema mapping set created', {
          description: `${data.pairs?.length ?? 0} schema alignment${
            (data.pairs?.length ?? 0) === 1 ? '' : 's'
          } proposed.`,
        })
        navigate({
          to: '/table-matching/$id',
          params: { id: data.table_mapping_set_id },
          search: { project_id: projectId },
        })
        return
      }

      const reader = res.body?.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let finalSetId: string | null = null
      let finalCount = 0

      if (reader) {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const parts = buffer.split('\n\n')
          buffer = parts.pop() || ''

          for (const chunk of parts) {
            const clean = chunk.trim()
            if (clean.startsWith('data: ')) {
              try {
                const parsed = JSON.parse(clean.slice(6))
                if (parsed.type === 'status') {
                  setStreamingStatus(parsed.message || 'Analyzing schemas…')
                  if (typeof parsed.progress === 'number') {
                    setStreamingProgress(parsed.progress)
                  }
                } else if (parsed.type === 'activity') {
                  setActivity(previous => [...previous.slice(-59), { message: parsed.message, fields: parsed.fields }])
                } else if (parsed.type === 'pair') {
                  if (parsed.pair) {
                    setStreamedPairs((prev) => [...prev, parsed.pair])
                  }
                  if (typeof parsed.progress === 'number') {
                    setStreamingProgress(parsed.progress)
                  }
                } else if (parsed.type === 'complete') {
                  setStreamingProgress(100)
                  setStreamingStatus(parsed.message || 'Completed')
                  finalSetId = parsed.table_mapping_set_id
                  finalCount = parsed.result?.pairs?.length || 0
                } else if (parsed.type === 'error') {
                  throw new Error(
                    parsed.message || 'Schema matching engine returned an error'
                  )
                }
              } catch (err: any) {
                if (err.message && !err.message.includes('JSON')) {
                  throw err
                }
              }
            }
          }
        }
      }

      if (finalSetId) {
        toast.success('Schema mapping set created', {
          description: `${finalCount} schema alignment${
            finalCount === 1 ? '' : 's'
          } proposed.`,
        })
        setCompletedSet(finalSetId)
        await navigate({
          to: '/table-matching/$id',
          params: { id: finalSetId },
          search: { project_id: projectId },
        })
        setSubmitting(false)
      } else {
        navigate({
          to: '/table-matching',
          search: { project_id: projectId },
        })
      }
    } catch (e: any) {
      const msg = e?.message || 'Failed to discover schema mappings'
      setError(msg)
      toast.error('Discovery failed', { description: msg })
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-background text-foreground pb-16">
      <div className="mx-auto w-full min-w-0 max-w-4xl space-y-5 px-1 py-4 sm:px-4 sm:py-6 lg:px-6">
        <div>
          <Link
            to="/schema-mapping"
            search={{ project_id: projectId }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to schema mappings</span>
          </Link>
        </div>

        <header className="border-b border-border/90 pb-5">
          <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-foreground">
            New Schema Mapping
          </h1>
          <p className="text-xs sm:text-[13px] text-muted-foreground mt-1 max-w-2xl leading-relaxed">
            Choose your source and target connectors to find the table pairs you’ll map.
          </p>
        </header>

        {error && (
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-background px-4 py-3 text-xs text-rose-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span className="flex-1 break-words leading-relaxed">{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="shrink-0 text-rose-400 hover:text-rose-700"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {(submitting || completedSet) && (
          <div className="studio-panel space-y-4 p-4 sm:p-5">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-3 min-w-0">
                {submitting && <LoaderCircle className="w-5 h-5 animate-spin text-primary shrink-0" />}
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-xs sm:text-sm font-semibold text-foreground">
                      {submitting ? 'Mapping in progress' : 'Mapping proposals ready'}
                    </h3>
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-[10px] font-medium text-foreground">
                      <span className={`h-1.5 w-1.5 rounded-full bg-primary ${submitting ? 'animate-pulse' : ''}`} />
                      {submitting ? 'Live' : 'Complete'}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-0.5 break-words">
                    {streamingStatus || 'Evaluating topological schemas…'}
                  </p>
                </div>
              </div>
              <span className="text-xs font-mono font-semibold text-foreground tabular-nums">
                {streamingProgress}%
              </span>
            </div>

            <div className="w-full bg-muted rounded-full h-1.5 overflow-hidden">
              <div
                className="bg-primary h-full rounded-full transition-all duration-300 ease-out"
                style={{ width: `${streamingProgress}%` }}
              />
            </div>

            {completedSet && <Link to="/table-matching/$id" params={{ id: completedSet }} search={{ project_id: projectId }} className="studio-utility">Review mapping proposals</Link>}
            {!!activity.length && <ul aria-label="Column matching activity" className="max-h-80 space-y-3 overflow-y-auto">
              {activity.slice(-12).reverse().map((item, index) => <li key={index} className="rounded-md bg-muted px-3 py-2 text-sm">
                <p className="font-medium">{item.message}</p>
                {item.fields?.map(field => <div key={field.target} className="mt-2 break-words text-xs text-muted-foreground">
                  <strong className="text-foreground">{field.source} → {field.target} · {Math.round(field.confidence * 100)}%</strong>
                  <p>{field.reason}</p>
                </div>)}
              </li>)}
            </ul>}
            {streamedPairs.length > 0 && (
              <div className="space-y-2 pt-3 border-t border-border">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <span>Proposed Alignments ({streamedPairs.length})</span>
                  <span>Confidence</span>
                </div>
                <div className="max-h-60 overflow-y-auto divide-y divide-border rounded-lg border border-border bg-background">
                  {streamedPairs.slice(-8).map((p) => (
                    <div
                      key={JSON.stringify([p.source_table, p.target_table])}
                      className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-wrap font-mono">
                        <span className="font-semibold text-foreground break-all">
                          {p.source_table}
                        </span>
                        <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                        <span className="font-semibold text-foreground break-all">
                          {p.target_table}
                        </span>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] font-semibold px-2 py-0.5 rounded border border-emerald-200 bg-emerald-50/70 text-emerald-700">
                        {(p.confidence_score * 100).toFixed(0)}%
                      </span>
                      {p.rationale && <p className="basis-full break-words text-muted-foreground">{p.rationale}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="studio-panel min-w-0">
          <div className="px-4 sm:px-6 py-4 border-b border-border">
            <h2 className="text-sm font-semibold text-foreground">
              Mapping Configuration
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Define the mapping set identity, connected endpoints, and
              matching thresholds.
            </p>
          </div>

          <div className="space-y-5 p-4 sm:p-6">
            <Section title="Identity">
              <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_8rem] gap-4">
                <Field label="Schema mapping set name" required>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="e.g. Customer CRM to OneLake Schema"
                    disabled={submitting}
                    className={inputClass}
                  />
                </Field>
                <Field label="Version tag">
                  <input
                    type="text"
                    value={versionTag}
                    onChange={(e) => setVersionTag(e.target.value)}
                    placeholder="1.0.0"
                    disabled={submitting}
                    className={`${inputClass} font-mono`}
                  />
                </Field>
              </div>
            </Section>

            <Section
              title="Connected Systems"
              hint="Only source and destination connectors registered by you in this project are listed."
            >
              <div className="grid grid-cols-1 lg:grid-cols-[repeat(2,minmax(0,1fr))] gap-4">
                <Field label="Source system" required>
                  <SystemCustomDropdown
                    projectId={projectId}
                    value={sourceSystemId}
                    onChange={setSourceSystemId}
                    kindFilter="SOURCE"
                    placeholder="Select source system…"
                    disabled={submitting}
                  />
                </Field>
                <Field label="Target system" required>
                  <SystemCustomDropdown
                    projectId={projectId}
                    value={targetSystemId}
                    onChange={setTargetSystemId}
                    kindFilter="TARGET"
                    placeholder="Select target system…"
                    disabled={submitting}
                  />
                </Field>
              </div>
              {sourceSystemId &&
                targetSystemId &&
                sourceSystemId === targetSystemId && (
                  <p className="text-xs text-rose-600 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>Source and target systems must be different.</span>
                  </p>
                )}
            </Section>

            <Section
              title="Ontology Grounding"
              hint="Optional. Semantic concept bindings improve schema matching accuracy. Without an ontology, matching uses structural and lexical similarity."
            >
              <Field label="Ontology version">
                <OntologyCustomDropdown
                  projectId={projectId}
                  value={ontologyVersionId}
                  onChange={setOntologyVersionId}
                  disabled={submitting}
                />
              </Field>
            </Section>

            <details className="space-y-3 rounded-md bg-muted/50 p-3 sm:p-4">
              <summary className="cursor-pointer text-sm font-semibold">AI and advanced matching options</summary>
            <Section title="Matching Strategy">
              <div className="rounded-xl border border-border bg-muted p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 space-y-1">
                    <label
                      htmlFor="use-ai"
                      className="cursor-pointer text-xs sm:text-[13px] font-semibold text-foreground block"
                    >
                      Use AI suggestions
                    </label>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Uses{' '}
                      <span className="font-mono text-[11px] text-foreground">
                        gpt-oss-120b
                      </span>{' '}
                      to evaluate business semantics and foreign-key topology.
                      Disable for pure deterministic scoring.
                    </p>
                  </div>
                  <button
                    id="use-ai"
                    type="button"
                    role="switch"
                    aria-checked={useAi}
                    disabled={submitting}
                    onClick={() => setUseAi(!useAi)}
                    className={`relative mt-0.5 inline-flex h-[22px] w-10 shrink-0 items-center rounded-full border transition-colors disabled:opacity-40 ${
                      useAi
                        ? 'border-primary bg-primary'
                        : 'border-border bg-slate-200'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 rounded-full bg-background shadow-xs transition-transform ${
                        useAi ? 'translate-x-[19px]' : 'translate-x-[3px]'
                      }`}
                    />
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium">Target tables per batch</label>
                <CustomSelect label="Target tables per batch" value={tableBatchSize} onChange={setTableBatchSize} disabled={submitting}
                  options={[{ value: '3', label: '3 tables' }, { value: '6', label: '6 tables' }, { value: '12', label: '12 tables' }]} />
              </div>
              <div className="pt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-medium text-foreground">
                    Minimum confidence threshold
                  </label>
                  <span className="text-xs font-mono font-semibold text-foreground tabular-nums">
                    {formatConfidence(minConfidence)}
                  </span>
                </div>
                <input
                  type="range"
                  min={MIN_ALLOWED_CONFIDENCE}
                  max={MAX_ALLOWED_CONFIDENCE}
                  step={CONFIDENCE_STEP}
                  value={minConfidence}
                  onChange={(e) => setMinConfidence(Number(e.target.value))}
                  disabled={submitting}
                  className="w-full accent-primary disabled:opacity-40"
                />
                <div className="flex items-center justify-between text-[11px] text-muted-foreground font-mono">
                  <span>{formatConfidence(MIN_ALLOWED_CONFIDENCE)}</span>
                  <span>{formatConfidence(MAX_ALLOWED_CONFIDENCE)}</span>
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Alignments below this threshold are filtered out automatically.
                </p>
              </div>
            </Section>

            <Section
              title="Reviewer Instructions"
              hint="Optional domain rules or naming conventions to guide the schema agent."
            >
              <textarea
                rows={3}
                value={customInstructions}
                onChange={(e) => setCustomInstructions(e.target.value)}
                placeholder="e.g. Prioritize schemas prefixed with 'cust_' and ignore '_archive' or '_temp' objects."
                disabled={submitting}
                className="w-full px-3 py-2.5 rounded-lg border border-border bg-background text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary transition disabled:opacity-50 resize-none"
              />
            </Section>
            </details>
          </div>

          <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-2.5 px-4 sm:px-6 py-4 border-t border-border bg-background rounded-b-xl">
            <Link
              to="/schema-mapping"
              search={{ project_id: projectId }}
              className="inline-flex items-center justify-center h-9 px-4 rounded-lg border border-border bg-background text-xs font-medium text-muted-foreground hover:bg-muted transition"
            >
              Cancel
            </Link>
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!canSubmit}
              className="inline-flex items-center justify-center gap-1.5 h-9 px-5 rounded-lg bg-primary text-white text-xs font-medium hover:bg-[#0059b3] disabled:opacity-40 disabled:cursor-not-allowed transition"
            >
              {submitting ? (
                <>
                  <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                  <span>Matching tables…</span>
                </>
              ) : (
                <>
                  <span>Find table pairs</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

const inputClass =
  'w-full h-9 px-3 rounded-lg border border-border bg-background text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary transition disabled:opacity-50'

function Section({
  title,
  hint,
  children,
}: {
  title: string
  hint?: string
  children: React.ReactNode
}) {
  return (
    <section className="space-y-2.5">
      <div>
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
          {title}
        </h3>
        {hint && (
          <p className="text-xs text-muted-foreground leading-relaxed mt-0.5">
            {hint}
          </p>
        )}
      </div>
      <div className="space-y-3">{children}</div>
    </section>
  )
}

function Field({
  label,
  required,
  children,
}: {
  label: string
  required?: boolean
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium text-foreground block">
        {label}
        {required && <span className="text-rose-500 ml-0.5">*</span>}
      </label>
      {children}
    </div>
  )
}

function SystemCustomDropdown({
  projectId,
  value,
  onChange,
  kindFilter = 'ALL',
  placeholder,
  disabled,
}: {
  projectId: string
  value: string
  onChange: (systemId: string) => void
  kindFilter?: 'SOURCE' | 'TARGET' | 'INTERMEDIATE' | 'ALL'
  placeholder?: string
  disabled?: boolean
}) {
  const [systems, setSystems] = useState<SystemOption[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const url = projectId
        ? `${API_BASE}/systems?project_id=${encodeURIComponent(projectId)}`
        : `${API_BASE}/systems`
      const res = await authenticatedFetch(url, {
        headers: authHeaders(),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.detail || `Load failed (${res.status})`)
      }
      const data = await res.json()
      const list: SystemOption[] = Array.isArray(data)
        ? data.map((s: any) => ({
            system_id: s.system_id,
            name: s.name || s.system_id,
            kind: (s.kind || '').toUpperCase().trim(),
            connector_type: s.connector_type || s.adapter_type,
          }))
        : []
      setSystems(list)
    } catch (e: any) {
      setError(e?.message || 'Failed to load systems')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    if (open) {
      document.addEventListener('mousedown', handleOutside)
      document.addEventListener('keydown', handleEsc)
    }
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleEsc)
    }
  }, [open])

  useEffect(() => {
    setPage(0)
  }, [query])

  const filtered = useMemo(() => {
    let list = systems
    if (kindFilter !== 'ALL') {
      list = list.filter((s) => s.kind === kindFilter)
    }
    const q = query.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.system_id.toLowerCase().includes(q) ||
        (s.connector_type || '').toLowerCase().includes(q)
    )
  }, [systems, kindFilter, query])

  const totalPages = Math.max(
    1,
    Math.ceil(filtered.length / DROPDOWN_PAGE_SIZE)
  )
  const paginated = useMemo(() => {
    const start = page * DROPDOWN_PAGE_SIZE
    return filtered.slice(start, start + DROPDOWN_PAGE_SIZE)
  }, [filtered, page])

  const current = filtered.find((s) => s.system_id === value)

  return (
    <div ref={containerRef} className="space-y-1.5 relative">
      <button
        type="button"
        role="combobox"
        aria-expanded={open}
        disabled={disabled || loading}
        onClick={() => setOpen((o) => !o)}
        className={`w-full min-h-[38px] px-3 py-1.5 rounded-lg border bg-background text-xs text-left flex items-center justify-between gap-2 transition disabled:opacity-50 disabled:cursor-not-allowed ${
          open
            ? 'border-primary ring-[3px] ring-primary/10'
            : 'border-border hover:border-border'
        }`}
      >
        <div className="min-w-0 flex-1">
          {current ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-foreground break-words">
                {current.name}
              </span>
              {current.connector_type && (
                <span className="font-mono text-[10.5px] text-muted-foreground">
                  {current.connector_type}
                </span>
              )}
            </div>
          ) : (
            <span className="text-muted-foreground">
              {loading
                ? 'Loading systems…'
                : filtered.length === 0
                ? kindFilter === 'SOURCE'
                  ? 'No source connectors registered'
                  : kindFilter === 'TARGET'
                  ? 'No target connectors registered'
                  : 'No connectors registered'
                : placeholder || 'Select a system'}
            </span>
          )}
        </div>
        <ChevronDown
          className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${
            open ? 'rotate-180 text-primary' : ''
          }`}
        />
      </button>

      {open && (
        <div className="absolute z-50 left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-xl overflow-hidden flex flex-col">
          <div className="p-2 border-b border-border bg-background">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search systems by name or type…"
                className="w-full h-8 pl-8 pr-7 rounded-lg border border-border bg-muted text-xs text-foreground placeholder:text-muted-foreground focus:bg-background focus:border-primary focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto divide-y divide-border">
            {paginated.length === 0 ? (
              <div className="p-5 text-center text-xs text-muted-foreground">
                No matching systems
              </div>
            ) : (
              paginated.map((s) => {
                const isSel = s.system_id === value
                return (
                  <button
                    key={s.system_id}
                    type="button"
                    onClick={() => {
                      onChange(s.system_id)
                      setOpen(false)
                    }}
                    className={`w-full text-left px-3.5 py-2.5 flex items-start justify-between gap-2 transition ${
                      isSel ? 'bg-muted' : 'hover:bg-muted'
                    }`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div
                        className={`text-xs break-words ${
                          isSel
                            ? 'font-semibold text-primary'
                            : 'font-medium text-foreground'
                        }`}
                      >
                        {s.name}
                      </div>
                      <div className="text-[10.5px] text-muted-foreground font-mono break-all">
                        {s.system_id}
                        {s.connector_type ? ` · ${s.connector_type}` : ''}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-[9.5px] font-mono font-semibold uppercase px-1.5 py-0.5 rounded border border-border bg-background text-muted-foreground">
                        {s.kind}
                      </span>
                      {isSel && (
                        <Check className="w-3.5 h-3.5 text-primary" />
                      )}
                    </div>
                  </button>
                )
              })
            )}
          </div>

          <div className="px-3 py-2 border-t border-border bg-muted flex items-center justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">
              {filtered.length === 0
                ? '0 systems'
                : `${page * DROPDOWN_PAGE_SIZE + 1}–${Math.min(
                    filtered.length,
                    (page + 1) * DROPDOWN_PAGE_SIZE
                  )} of ${filtered.length}`}
            </span>
            {totalPages > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-1 font-mono text-foreground">
                  {page + 1}/{totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages - 1}
                  onClick={() =>
                    setPage((p) => Math.min(totalPages - 1, p + 1))
                  }
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {error && (
        <p className="text-xs text-rose-600 flex items-center gap-1">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </div>
  )
}

function OntologyCustomDropdown({
  projectId,
  value,
  onChange,
  disabled,
}: {
  projectId: string
  value: string
  onChange: (ontologyId: string) => void
  disabled?: boolean
}) {
  const [options, setOptions] = useState<OntologyOption[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await authenticatedFetch(
        `${API_BASE}/ontologies?project_id=${encodeURIComponent(projectId)}`,
        { headers: authHeaders() }
      )
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.detail || `Load failed (${res.status})`)
      }
      const data = await res.json()
      const list: OntologyOption[] = Array.isArray(data)
        ? data.map((o: any) => ({
            ontology_version_id: o.ontology_version_id,
            name: o.name || 'Untitled Ontology',
            version_tag: o.version_tag || '1.0.0',
            domain: o.domain,
          }))
        : []
      setOptions(list)
    } catch (e: any) {
      setError(e?.message || 'Failed to load ontologies')
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    const handleOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    if (open) {
      document.addEventListener('mousedown', handleOutside)
      document.addEventListener('keydown', handleEsc)
    }
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleEsc)
    }
  }, [open])

  useEffect(() => {
    setPage(0)
  }, [query])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (o) =>
        o.name.toLowerCase().includes(q) ||
        o.ontology_version_id.toLowerCase().includes(q) ||
        (o.domain || '').toLowerCase().includes(q)
    )
  }, [options, query])

  const totalPages = Math.max(
    1,
    Math.ceil(filtered.length / DROPDOWN_PAGE_SIZE)
  )
  const paginated = useMemo(() => {
    const start = page * DROPDOWN_PAGE_SIZE
    return filtered.slice(start, start + DROPDOWN_PAGE_SIZE)
  }, [filtered, page])

  const current = options.find((o) => o.ontology_version_id === value)

  return (
    <div ref={containerRef} className="space-y-1.5 relative">
      <button
        type="button"
        role="combobox"
        aria-expanded={open}
        disabled={disabled || loading}
        onClick={() => setOpen((o) => !o)}
        className={`w-full min-h-[38px] px-3 py-1.5 rounded-lg border bg-background text-xs text-left flex items-center justify-between gap-2 transition disabled:opacity-50 disabled:cursor-not-allowed ${
          open
            ? 'border-primary ring-[3px] ring-primary/10'
            : 'border-border hover:border-border'
        }`}
      >
        <div className="min-w-0 flex-1">
          {current ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-foreground break-words">
                {current.name}
              </span>
              <span className="text-[10.5px] text-muted-foreground font-mono">
                v{current.version_tag}
              </span>
            </div>
          ) : (
            <span className="text-muted-foreground">
              {loading
                ? 'Loading ontologies…'
                : 'No ontology selected (structural & lexical matching)'}
            </span>
          )}
        </div>
        <ChevronDown
          className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${
            open ? 'rotate-180 text-primary' : ''
          }`}
        />
      </button>

      {open && (
        <div className="absolute z-50 left-0 right-0 mt-1 bg-background border border-border rounded-xl shadow-xl overflow-hidden flex flex-col">
          <div className="p-2 border-b border-border bg-background">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search ontologies by name or domain…"
                className="w-full h-8 pl-8 pr-7 rounded-lg border border-border bg-muted text-xs text-foreground placeholder:text-muted-foreground focus:bg-background focus:border-primary focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="max-h-64 overflow-y-auto divide-y divide-border">
            <button
              type="button"
              onClick={() => {
                onChange('')
                setOpen(false)
              }}
              className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs transition ${
                !value ? 'bg-muted' : 'hover:bg-muted'
              }`}
            >
              <span className="text-muted-foreground">
                No ontology — structural & lexical matching
              </span>
              {!value && <Check className="w-3.5 h-3.5 text-primary" />}
            </button>

            {paginated.map((o) => {
              const isSel = o.ontology_version_id === value
              return (
                <button
                  key={o.ontology_version_id}
                  type="button"
                  onClick={() => {
                    onChange(o.ontology_version_id)
                    setOpen(false)
                  }}
                  className={`w-full text-left px-3.5 py-2.5 flex items-start justify-between gap-2 transition ${
                    isSel ? 'bg-muted' : 'hover:bg-muted'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div
                      className={`text-xs break-words ${
                        isSel
                          ? 'font-semibold text-primary'
                          : 'font-medium text-foreground'
                      }`}
                    >
                      {o.name}
                    </div>
                    <div className="text-[10.5px] text-muted-foreground font-mono break-all">
                      v{o.version_tag}
                      {o.domain ? ` · ${o.domain}` : ''}
                    </div>
                  </div>
                  {isSel && (
                    <Check className="w-3.5 h-3.5 text-primary shrink-0 mt-0.5" />
                  )}
                </button>
              )
            })}

            {paginated.length === 0 && !loading && (
              <div className="px-3.5 py-4 text-center text-xs text-muted-foreground">
                No matching ontologies
              </div>
            )}
          </div>

          <div className="px-3 py-2 border-t border-border bg-muted flex items-center justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">
              {filtered.length === 0
                ? '0 ontologies'
                : `${page * DROPDOWN_PAGE_SIZE + 1}–${Math.min(
                    filtered.length,
                    (page + 1) * DROPDOWN_PAGE_SIZE
                  )} of ${filtered.length}`}
            </span>
            {totalPages > 1 && (
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  disabled={page === 0}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <span className="px-1 font-mono text-foreground">
                  {page + 1}/{totalPages}
                </span>
                <button
                  type="button"
                  disabled={page >= totalPages - 1}
                  onClick={() =>
                    setPage((p) => Math.min(totalPages - 1, p + 1))
                  }
                  className="p-1 rounded border border-border bg-background text-muted-foreground hover:bg-muted disabled:opacity-40"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {error && (
        <p className="text-xs text-rose-600 flex items-center gap-1">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </div>
  )
}
