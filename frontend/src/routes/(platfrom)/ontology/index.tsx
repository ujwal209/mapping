import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { OntologyDocumentPicker } from '../../../components/OntologyDocumentPicker'
import { copyOntologySelection, pasteOntologySelection } from '../../../lib/ontologyClipboard'
import { drainOntologyAutosave } from '../../../lib/ontologyAutosave'
import { OntologyResponseActions, type ResponseFeedback } from '../../../components/OntologyResponseActions'
import { OntologyPromptStarters } from '../../../components/OntologyPromptStarters'
import { makeOntologySession, needsContinuation, OntologyChatSessions, summarizeUserRequests, useOntologyChatSessions, type OntologyChatSession } from '../../../components/OntologyChatSessions'
import { ConfirmDeleteModal } from '../../../components/ConfirmDeleteModal'
import { StudioWordmark } from '../../../components/StudioIdentity'
import { ListPagination, useListPage } from '../../../components/ListPagination'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router'
import { OntologyChatMarkdown } from '../../../components/OntologyChatMarkdown'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ClipboardPaste,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  Expand,
  FileText,
  GitBranch,
  Hand,
  Layers,
  LayoutGrid,
  Link2,
  Loader2,
  Map as MapIcon,
  Maximize2,
  Minus,
  MousePointer2,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Send,
  Shrink,
  Table2,
  Trash2,
  Workflow,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { CustomSelect } from '../../../components/CustomSelect'
import { ApiError, tokenStorage } from '../../../lib/authApi'
import {
  activeProjectStorage,
} from '../../../lib/api/projectsApi'
import {
  ontologyApi,
  type OntologyAttribute,
  type OntologyEntity,
  type OntologyModel,
} from '../../../lib/api/ontologiesApi'

export const Route = createFileRoute('/(platfrom)/ontology/')({
  validateSearch: (search: Record<string, unknown>): { version_id?: string; section?: 'knowledge' | 'kb-chat' } => ({
    version_id:
      typeof search.version_id === 'string' && search.version_id.trim()
        ? search.version_id
        : undefined,
    section: search.section === 'knowledge' || search.section === 'kb-chat' ? search.section : undefined,
  }),
  beforeLoad: ({ search }) => {
    if (search.section) throw redirect({
      to: search.section === 'knowledge' ? '/ontology/knowledge' : '/ontology/ask-kb',
      search: { version_id: search.version_id },
      replace: true,
    })
  },
  component: OntologyStudioPage,
})

/* ────────────────────────────────────────────────────────────
   CONSTANTS
   ──────────────────────────────────────────────────────────── */
const CARD_W = 264
const CARD_COLLAPSED_H = 52
const MINIMAP_W = 196
const MINIMAP_H = 132
const MIN_ZOOM = 0.25
const MAX_ZOOM = 2.5
const GRID_BASE = 24
const SURFACE = 'var(--studio-canvas)'
const ARCHITECT_NAME = 'Ask AI'
const graphStarterPrompts = [
  'Explain the entities and relationships in this graph.',
  'Review and improve the relationships.',
  'Suggest missing entities for this ontology.',
]
const FONT_STACK =
  "'Google Sans', system-ui, -apple-system, BlinkMacSystemFont, sans-serif"

function graphJournalKey(graph: Pick<OntologyModel, 'project_id' | 'ontology_version_id'>) {
  const claims = tokenStorage.get()?.split('.')[1]
  if (!claims) return null
  const principal = JSON.parse(atob(claims.replace(/-/g, '+').replace(/_/g, '/')))
  return typeof principal.sub === 'string'
    ? `ms:ontology-draft:${principal.tenant_id ?? ''}:${principal.sub}:${graph.project_id}:${graph.ontology_version_id}`
    : null
}

function writeGraphJournal(graph: OntologyModel) {
  try {
    const key = graphJournalKey(graph)
    if (key) sessionStorage.setItem(key, JSON.stringify(graph))
  } catch { /* Autosave still runs when browser storage is unavailable. */ }
}

function readGraphJournal(server: OntologyModel): OntologyModel | null {
  try {
    const key = graphJournalKey(server)
    const graph = key && JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (graph && server.status === 'DRAFT' && graph.project_id === server.project_id
      && graph.ontology_version_id === server.ontology_version_id && Array.isArray(graph.entities) && Array.isArray(graph.relationships)) return graph
  } catch { /* Use the server copy if a saved draft cannot be read. */ }
  return null
}

function clearGraphJournal(graph: OntologyModel) {
  try {
    const key = graphJournalKey(graph)
    if (key) sessionStorage.removeItem(key)
  } catch { /* The graph has already been persisted on the server. */ }
}

function entityTone(category?: string) {
  const label = category?.trim().toLowerCase() ?? ''
  if (!label || label === 'master data') return 0
  return 1 + Array.from(label).reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 2
}

function GraphListSearch({ label, placeholder, value, onChange }: {
  label: string; placeholder: string; value: string; onChange: (value: string) => void
}) {
  return (
    <div className="studio-graph-list-search">
      <h2>{label}</h2>
      <label>
        <Search size={16} aria-hidden="true" />
        <input type="search" aria-label={`Search ${label.toLowerCase()}`} placeholder={placeholder}
          value={value} onChange={(event) => onChange(event.target.value)} />
      </label>
    </div>
  )
}

/* ────────────────────────────────────────────────────────────
   MAIN PAGE
   ──────────────────────────────────────────────────────────── */
function OntologyStudioPage() {
  const { version_id } = Route.useSearch()
  const navigate = useNavigate()

  const [projectId] = useState<string>(
    activeProjectStorage.get() || ''
  )
  const [ontologies, setOntologies] = useState<OntologyModel[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [registrySearch, setRegistrySearch] = useState('')
  const [entitySearch, setEntitySearch] = useState('')
  const [relationshipSearch, setRelationshipSearch] = useState('')

  const viewMode = version_id ? 'builder' : 'registry'
  const [detailError, setDetailError] = useState('')
  const [selectedOntology, setSelectedOntology] =
    useState<OntologyModel | null>(null)
  const [loadingOnt, setLoadingOnt] = useState(Boolean(version_id))
  const [graphTab, setActiveTab] = useState<'graph' | 'table' | 'relationships'>('graph')
  const activeTab = graphTab
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saveError, setSaveError] = useState<{ message: string; retry: boolean } | null>(null)
  const pendingGraph = useRef<OntologyModel | null>(null)
  const saveTask = useRef<Promise<OntologyModel | undefined> | null>(null)
  const activeVersion = useRef(version_id)
  activeVersion.current = version_id
  const [toast, setToast] = useState<string | null>(null)
  const [isAgentOpen, setIsAgentOpen] = useState(false)
  const [applyingGraph, setApplyingGraph] = useState(false)
  const [metadataOpen, setMetadataOpen] = useState(false)

  const [deleteTarget, setDeleteTarget] = useState<OntologyModel | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)

  const [entityModalOpen, setEntityModalOpen] = useState(false)
  const [editingEntityIdx, setEditingEntityIdx] = useState<number | null>(null)
  const [entityNameInput, setEntityNameInput] = useState('')
  const [entityDescInput, setEntityDescInput] = useState('')

  const [attrModalEntityIdx, setAttrModalEntityIdx] = useState<number | null>(
    null
  )
  const [attrName, setAttrName] = useState('')
  const [attrType, setAttrType] = useState('string')
  const [attrIsPk, setAttrIsPk] = useState(false)
  const [attrIsFk, setAttrIsFk] = useState(false)
  const [attrNullable, setAttrNullable] = useState(true)

  const [relModalOpen, setRelModalOpen] = useState(false)
  const [editingRel, setEditingRel] = useState<{ ontologyId: string; id?: string; index: number } | null>(null)
  const [relSource, setRelSource] = useState('')
  const [relTarget, setRelTarget] = useState('')
  const [relCardinality, setRelCardinality] = useState('1:N')
  const [relLabel, setRelLabel] = useState('')
  const [relDescription, setRelDescription] = useState('')

  /* Collapsible groups in tables & canvas (empty Set = minimized by default) */
  const [expandedCanvasCardIds, setExpandedCanvasCardIds] = useState<
    Set<string>
  >(new Set())
  const [expandedEntityIds, setExpandedEntityIds] = useState<Set<string>>(
    new Set()
  )
  const [expandedRelationshipIds, setExpandedRelationshipIds] = useState<
    Set<string>
  >(new Set())

  /* Canvas */
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 48, y: 48 })
  const [isPanning, setIsPanning] = useState(false)
  const panStartRef = useRef({ x: 0, y: 0 })

  const [canvasTool, setCanvasTool] = useState<'hand' | 'select'>('hand')
  const [showMinimap, setShowMinimap] = useState(true)
  const [selectedEntityIds, setSelectedEntityIds] = useState<string[]>([])
  const [selectionBox, setSelectionBox] = useState<{
    startX: number
    startY: number
    currentX: number
    currentY: number
  } | null>(null)
  const isSelectingRef = useRef(false)
  const [draggingEntityIdx, setDraggingEntityIdx] = useState<number | null>(
    null
  )
  const dragOffsetRef = useRef({ x: 0, y: 0 })
  const dragPositionsRef = useRef(new Map<number, { x: number; y: number }>())
  const canvasRef = useRef<HTMLDivElement>(null)
  const clipboardOffset = useRef(0)

  const notify = (msg: string) => {
    setToast(msg)
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2400)
  }

  const getEntityPos = useCallback(
    (ent: OntologyEntity, fallbackIdx: number) => {
      if (
        ent.position &&
        typeof ent.position.x === 'number' &&
        typeof ent.position.y === 'number'
      ) {
        return ent.position
      }
      return {
        x: (fallbackIdx % 4) * 300 + 48,
        y: Math.floor(fallbackIdx / 4) * 116 + 48,
      }
    },
    []
  )

  const getCardHeight = useCallback(
    (ent: OntologyEntity, idx: number) => {
      const id = ent.entity_id || String(idx)
      const attributeCount = ent.attributes?.length || 0
      const bodyHeight = attributeCount ? Math.min(attributeCount * 28, 168) : 44
      return CARD_COLLAPSED_H + (expandedCanvasCardIds.has(id) ? bodyHeight : 0)
    },
    [expandedCanvasCardIds]
  )

  const normalizeEntityPositions = useCallback(
    (ont: OntologyModel): OntologyModel => {
      const entities = (ont.entities || []).map((ent, idx) => {
        if (
          ent.position &&
          typeof ent.position.x === 'number' &&
          typeof ent.position.y === 'number'
        ) {
          return ent
        }
        return {
          ...ent,
          position: {
            x: (idx % 4) * 300 + 48,
            y: Math.floor(idx / 4) * 116 + 48,
          },
        }
      })
      return { ...ont, entities, relationships: ont.relationships || [] }
    },
    []
  )

  const loadOntologies = useCallback(async () => {
    setLoadingList(true)
    setListError(null)
    try {
      if (projectId) setOntologies(await ontologyApi.list(projectId))
    } catch (err) {
      setListError(err instanceof ApiError ? err.message : 'Unable to load ontologies.')
    } finally {
      setLoadingList(false)
    }
  }, [projectId])

  useEffect(() => {
    if (pendingGraph.current?.ontology_version_id !== version_id) pendingGraph.current = null
    if (!version_id) {
      void loadOntologies()
      return
    }
    const request = new AbortController()
    setLoadingOnt(true)
    setDetailError('')
    setSelectedOntology(null)
    setDirty(false)
    setSaveError(null)
    setApplyingGraph(false)
    setIsAgentOpen(false)
    setMetadataOpen(false)
    setActiveTab('graph')
    setPan({ x: 48, y: 48 })
    setZoom(1)
    setSelectedEntityIds([])
    setExpandedCanvasCardIds(new Set())
    setExpandedEntityIds(new Set())
    setExpandedRelationshipIds(new Set())
    ontologyApi.get(version_id, request.signal).then((ontology) => {
      if (request.signal.aborted) return
      if (ontology.project_id !== projectId) throw new Error('This ontology belongs to another project.')
      const recovered = readGraphJournal(ontology)
      setSelectedOntology(normalizeEntityPositions(recovered || ontology))
      if (recovered && !pendingGraph.current) {
        pendingGraph.current = recovered
        setDirty(true)
      }
    }).catch((error: unknown) => {
      if (!request.signal.aborted) setDetailError(error instanceof Error ? error.message : 'Could not open ontology.')
    }).finally(() => {
      if (!request.signal.aborted) setLoadingOnt(false)
    })
    return () => request.abort()
  }, [loadOntologies, normalizeEntityPositions, projectId, version_id])

  const openBuilder = (ontology: OntologyModel) => {
    void navigate({ to: '/ontology', search: { version_id: ontology.ontology_version_id } })
  }

  const recordGraph = (graph: OntologyModel, persist = true) => {
    if (graph.status && graph.status !== 'DRAFT') {
      notify('Create a draft version before editing this ontology.')
      return
    }
    pendingGraph.current = graph
    if (persist) writeGraphJournal(graph)
    setSelectedOntology(graph)
    setDirty(true)
    setSaveError(null)
  }

  const persistGraph = useCallback(async (target: OntologyModel) => {
      const cleanEntities = (target.entities || []).map((ent, i) => ({
        ...ent,
        entity_id: ent.entity_id,
        name: ent.name,
        label: ent.label || ent.name,
        description: ent.description || '',
        category: ent.category || 'Master Data',
        position: getEntityPos(ent, i),
        attributes: (ent.attributes || []).map((a) => ({
          ...a,
          is_pk: a.is_pk ?? a.is_primary_key ?? false,
          is_primary_key: a.is_primary_key ?? a.is_pk ?? false,
          is_fk: a.is_fk ?? a.is_foreign_key ?? false,
          is_foreign_key: a.is_foreign_key ?? a.is_fk ?? false,
          nullable: a.nullable ?? a.is_nullable ?? true,
          is_nullable: a.is_nullable ?? a.nullable ?? true,
        })),
      }))

      const entMap = new Map<string, OntologyEntity>()
      cleanEntities.forEach((e) => {
        entMap.set(e.name.toLowerCase(), e)
        if (e.entity_id) entMap.set(e.entity_id.toLowerCase(), e)
      })

      const cleanRels = (target.relationships || []).map((r) => {
        const srcRef = (
          r.source_entity ||
          r.source_entity_name ||
          r.source_entity_id ||
          ''
        ).toLowerCase()
        const tgtRef = (
          r.target_entity ||
          r.target_entity_name ||
          r.target_entity_id ||
          ''
        ).toLowerCase()
        const srcEnt = entMap.get(srcRef)
        const tgtEnt = entMap.get(tgtRef)
        const srcName =
          srcEnt?.name || r.source_entity || r.source_entity_name || 'src'
        const tgtName =
          tgtEnt?.name || r.target_entity || r.target_entity_name || 'tgt'
        const label = r.label || 'rel'

        return {
          ...r,
          relationship_id: r.relationship_id,
          name: r.name || `${srcName}_${label}_${tgtName}`,
          label,
          source_entity: srcName,
          source_entity_name: srcName,
          source_entity_id: srcEnt?.entity_id || r.source_entity_id || '',
          target_entity: tgtName,
          target_entity_name: tgtName,
          target_entity_id: tgtEnt?.entity_id || r.target_entity_id || '',
          cardinality: r.cardinality || '1:N',
          relation_type: r.relation_type || 'ASSOCIATION',
          description: r.description || '',
        }
      })

      const updated = await ontologyApi.update(target.ontology_version_id, {
        name: target.name,
        domain: target.domain,
        version_tag: target.version_tag,
        description: target.description,
        entities: cleanEntities,
        relationships: cleanRels,
      }, AbortSignal.timeout(15_000))
      return normalizeEntityPositions(updated || target)
  }, [getEntityPos, normalizeEntityPositions])

  const handleSaveOntology = useCallback(() => {
    if (saveTask.current) return saveTask.current
    if (!pendingGraph.current) return Promise.resolve(undefined)
    setSaving(true)
    const task = drainOntologyAutosave({
      pending: pendingGraph,
      persist: persistGraph,
      paused: () => dragPositionsRef.current.size > 0,
      onError: (target, error) => {
        if (activeVersion.current === target.ontology_version_id) {
          setSaveError({
            message: error instanceof Error ? error.message : 'Could not sync changes.',
            retry: !(error instanceof ApiError) || error.status >= 500 || error.status === 429,
          })
        } else if (pendingGraph.current === target) {
          pendingGraph.current = null
        }
      },
      onSynced: (target, latest) => {
        clearGraphJournal(target)
        if (activeVersion.current === target.ontology_version_id) {
          setSelectedOntology(latest)
          setOntologies((previous) => previous.map((item) => item.ontology_version_id === target.ontology_version_id ? latest : item))
          setDirty(false)
          setSaveError(null)
        }
      },
    }).finally(() => {
      saveTask.current = null
      setSaving(false)
    })
    saveTask.current = task
    return task
  }, [persistGraph])

  useEffect(() => {
    if (!dirty || saving || draggingEntityIdx !== null || (saveError && !saveError.retry)) return
    const timer = window.setTimeout(() => { void handleSaveOntology() }, saveError ? 4000 : 260)
    return () => window.clearTimeout(timer)
  }, [dirty, saving, draggingEntityIdx, selectedOntology, saveError, handleSaveOntology])

  useEffect(() => {
    const preserve = () => { if (pendingGraph.current) writeGraphJournal(pendingGraph.current) }
    window.addEventListener('pagehide', preserve)
    return () => {
      window.removeEventListener('pagehide', preserve)
      preserve()
    }
  }, [])

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await ontologyApi.delete(deleteTarget.ontology_version_id)
      setOntologies((prev) =>
        prev.filter(
          (o) => o.ontology_version_id !== deleteTarget.ontology_version_id
        )
      )
      if (
        selectedOntology?.ontology_version_id ===
        deleteTarget.ontology_version_id
      ) {
        setSelectedOntology(null)
        void navigate({ to: '/ontology', search: {} })
      }
      setDeleteTarget(null)
      notify('Deleted')
    } catch {
      notify('Delete failed')
    } finally {
      setDeleting(false)
    }
  }

  /* ── Viewport & Zoom helpers ──────────────────────────────── */
  const handleFitView = useCallback(() => {
    if (
      !selectedOntology ||
      selectedOntology.entities.length === 0 ||
      !canvasRef.current
    )
      return
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity
    selectedOntology.entities.forEach((ent, i) => {
      const pos = getEntityPos(ent, i)
      const h = getCardHeight(ent, i)
      if (pos.x < minX) minX = pos.x
      if (pos.y < minY) minY = pos.y
      if (pos.x + CARD_W > maxX) maxX = pos.x + CARD_W
      if (pos.y + h > maxY) maxY = pos.y + h
    })
    const rect = canvasRef.current.getBoundingClientRect()
    const padding = 88
    const contentW = maxX - minX + padding * 2
    const contentH = maxY - minY + padding * 2
    const scaleX = rect.width / contentW
    const scaleY = rect.height / contentH
    const nextZoom = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.min(scaleX, scaleY, 1.05))
    )
    const nextPanX =
      (rect.width - (maxX - minX) * nextZoom) / 2 - minX * nextZoom
    const nextPanY =
      (rect.height - (maxY - minY) * nextZoom) / 2 - minY * nextZoom
    setZoom(+nextZoom.toFixed(3))
    setPan({ x: Math.round(nextPanX), y: Math.round(nextPanY) })
  }, [selectedOntology, getEntityPos, getCardHeight])

  const zoomAtCenter = useCallback((factor: number) => {
    const el = canvasRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const cx = rect.width / 2
    const cy = rect.height / 2
    setZoom((prev) => {
      const next = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, +(prev * factor).toFixed(3))
      )
      setPan((p) => ({
        x: cx - ((cx - p.x) * next) / prev,
        y: cy - ((cy - p.y) * next) / prev,
      }))
      return next
    })
  }, [])

  /* ── Smooth Ctrl/Cmd + wheel zoom & keyboard zoom ─────────── */
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        e.stopPropagation()
        const rect = el.getBoundingClientRect()
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        const clampedDelta = Math.max(-100, Math.min(100, e.deltaY))
        const factor = Math.exp(-clampedDelta * 0.0025)

        setZoom((prev) => {
          const next = Math.min(
            MAX_ZOOM,
            Math.max(MIN_ZOOM, +(prev * factor).toFixed(4))
          )
          setPan((p) => ({
            x: mx - ((mx - p.x) * next) / prev,
            y: my - ((my - p.y) * next) / prev,
          }))
          return next
        })
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        ['INPUT', 'TEXTAREA'].includes(
          (e.target as HTMLElement)?.tagName || ''
        )
      ) {
        return
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault()
        zoomAtCenter(1.15)
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault()
        zoomAtCenter(0.87)
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault()
        setZoom(1)
      }
    }

    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('keydown', onKeyDown)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('keydown', onKeyDown)
    }
  }, [viewMode, activeTab, loadingOnt, selectedOntology, zoomAtCenter])

  function selectAllEntities() {
    if (selectedOntology) setSelectedEntityIds(selectedOntology.entities.map((entity, index) => entity.entity_id || String(index)))
  }

  function canvasShortcut(event: React.KeyboardEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() === 'a') {
        event.preventDefault()
        selectAllEntities()
      } else if (event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!saving && dirty) void handleSaveOntology()
      }
    } else if (!event.altKey && event.key.toLowerCase() === 'h') {
      event.preventDefault()
      setCanvasTool('hand')
    } else if (!event.altKey && event.key.toLowerCase() === 'm') {
      event.preventDefault()
      setCanvasTool('select')
    } else if (event.key === 'Escape') {
      setSelectedEntityIds([])
    } else if (event.key === 'Delete' && selectedEntityIds.length && !saving) {
      event.preventDefault()
      setBulkDeleteOpen(true)
    }
  }

  function selectedGraphText() {
    return selectedOntology ? copyOntologySelection(selectedOntology, selectedEntityIds) : ''
  }

  function pasteGraph(text: string) {
    if (!selectedOntology) return
    const offset = 32 + clipboardOffset.current * 24
    const copied = pasteOntologySelection(text, selectedOntology, {
      x: Math.max(0, -pan.x / zoom) + offset,
      y: Math.max(0, -pan.y / zoom) + offset,
    })
    if (!copied) {
      notify('Copy entities from a graph before pasting.')
      return
    }
    clipboardOffset.current = (clipboardOffset.current + 1) % 8
    recordGraph({
      ...selectedOntology,
      entities: [...selectedOntology.entities, ...copied.entities],
      relationships: [...selectedOntology.relationships, ...copied.relationships],
    })
    setSelectedEntityIds(copied.entities.map((entity) => entity.entity_id!))
    notify(`Pasted ${copied.entities.length} ${copied.entities.length === 1 ? 'entity' : 'entities'}`)
  }

  /* ── Canvas pointer handlers ──────────────────────────────── */
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.button !== 1) return
    if (e.target !== e.currentTarget) return
    e.currentTarget.focus({ preventScroll: true })

    if (canvasTool === 'hand') {
      e.preventDefault()
      setIsPanning(true)
      panStartRef.current = { x: e.clientX - pan.x, y: e.clientY - pan.y }
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    } else if (canvasTool === 'select') {
      if (!e.shiftKey) setSelectedEntityIds([])
      isSelectingRef.current = true
      setSelectionBox({
        startX: e.clientX,
        startY: e.clientY,
        currentX: e.clientX,
        currentY: e.clientY,
      })
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    }
  }

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (canvasTool === 'hand' && isPanning) {
      setPan({
        x: e.clientX - panStartRef.current.x,
        y: e.clientY - panStartRef.current.y,
      })
    } else if (canvasTool === 'select' && isSelectingRef.current) {
      setSelectionBox((prev) =>
        prev ? { ...prev, currentX: e.clientX, currentY: e.clientY } : null
      )
    }
  }

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (canvasTool === 'hand' && isPanning) {
      setIsPanning(false)
      try {
        ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
      } catch {}
    } else if (
      canvasTool === 'select' &&
      isSelectingRef.current &&
      selectionBox &&
      selectedOntology
    ) {
      if (canvasRef.current) {
        const rect = canvasRef.current.getBoundingClientRect()
        const boxX1 =
          Math.min(selectionBox.startX, selectionBox.currentX) - rect.left
        const boxY1 =
          Math.min(selectionBox.startY, selectionBox.currentY) - rect.top
        const boxX2 =
          Math.max(selectionBox.startX, selectionBox.currentX) - rect.left
        const boxY2 =
          Math.max(selectionBox.startY, selectionBox.currentY) - rect.top
        if (boxX2 - boxX1 > 5 || boxY2 - boxY1 > 5) {
          const cardW = CARD_W * zoom
          const newlySelected: string[] = []
          selectedOntology.entities.forEach((ent, i) => {
            const pos = getEntityPos(ent, i)
            const cardH = getCardHeight(ent, i) * zoom
            const screenX = pan.x + pos.x * zoom
            const screenY = pan.y + pos.y * zoom
            const overlaps =
              screenX < boxX2 &&
              screenX + cardW > boxX1 &&
              screenY < boxY2 &&
              screenY + cardH > boxY1
            if (overlaps) newlySelected.push(ent.entity_id || String(i))
          })
          setSelectedEntityIds((prev) =>
            Array.from(new Set([...prev, ...newlySelected]))
          )
        }
      }
      isSelectingRef.current = false
      setSelectionBox(null)
      try {
        ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
      } catch {}
    }
  }

  /* ── Entity drag ──────────────────────────────────────────── */
  const handleEntityPointerDown = (e: React.PointerEvent, idx: number) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button') || !selectedOntology) return
    e.stopPropagation()
    canvasRef.current?.focus({ preventScroll: true })
    const ent = selectedOntology.entities[idx]
    const entId = ent.entity_id || String(idx)
    if (e.shiftKey) {
      setSelectedEntityIds((previous) => previous.includes(entId)
        ? previous.filter((id) => id !== entId) : [...previous, entId])
      return
    }
    const group = selectedEntityIds.includes(entId) ? selectedEntityIds : [entId]
    setSelectedEntityIds(group)
    dragPositionsRef.current = new Map(selectedOntology.entities.flatMap((entity, index) =>
      group.includes(entity.entity_id || String(index)) ? [[index, getEntityPos(entity, index)] as const] : [],
    ))

    const pos = getEntityPos(ent, idx)
    setDraggingEntityIdx(idx)
    dragOffsetRef.current = {
      x: e.clientX / zoom - pos.x,
      y: e.clientY / zoom - pos.y,
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const handleEntityPointerMove = (e: React.PointerEvent) => {
    if (draggingEntityIdx === null || !selectedOntology) return
    const positions = dragPositionsRef.current
    const anchor = positions.get(draggingEntityIdx)
    if (!anchor) return
    const minX = Math.min(...Array.from(positions.values(), (item) => item.x))
    const minY = Math.min(...Array.from(positions.values(), (item) => item.y))
    const deltaX = Math.max(-minX, Math.round((e.clientX / zoom - dragOffsetRef.current.x - anchor.x) / 8) * 8)
    const deltaY = Math.max(-minY, Math.round((e.clientY / zoom - dragOffsetRef.current.y - anchor.y) / 8) * 8)
    if (!deltaX && !deltaY && selectedOntology.entities[draggingEntityIdx].position?.x === anchor.x
      && selectedOntology.entities[draggingEntityIdx].position?.y === anchor.y) return
    const graph = pendingGraph.current ?? selectedOntology
    recordGraph({
      ...graph,
      entities: graph.entities.map((entity, index) => {
        const start = positions.get(index)
        return start ? { ...entity, position: { x: start.x + deltaX, y: start.y + deltaY } } : entity
      }),
    }, false)
  }

  const handleEntityPointerUp = (e: React.PointerEvent) => {
    if (draggingEntityIdx !== null && selectedOntology) {
      if (pendingGraph.current) writeGraphJournal(pendingGraph.current)
      setDraggingEntityIdx(null)
      dragPositionsRef.current = new Map()
      try {
        ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
      } catch {}
    }
  }

  const handleAutoLayout = () => {
    if (!selectedOntology) return
    const anyExpanded = expandedCanvasCardIds.size > 0
    const cols = Math.max(
      2,
      Math.ceil(Math.sqrt(selectedOntology.entities.length))
    )
    const rowSpacing = anyExpanded ? 268 : 112
    const nextEntities = selectedOntology.entities.map((ent, idx) => ({
      ...ent,
      position: {
        x: (idx % cols) * 308 + 48,
        y: Math.floor(idx / cols) * rowSpacing + 48,
      },
    }))
    const updated = { ...selectedOntology, entities: nextEntities }
    recordGraph(updated)
    setTimeout(handleFitView, 40)
    notify('Layout arranged')
  }

  const toggleCanvasCardExpand = (id: string) => {
    setExpandedCanvasCardIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleAllCanvasCards = () => {
    if (!selectedOntology) return
    if (expandedCanvasCardIds.size > 0) {
      setExpandedCanvasCardIds(new Set())
    } else {
      const allIds = selectedOntology.entities.map(
        (ent, idx) => ent.entity_id || String(idx)
      )
      setExpandedCanvasCardIds(new Set(allIds))
    }
  }

  /* ── CRUD ────────────────────────────────────────────────── */
  const openCreateEntityModal = () => {
    setEditingEntityIdx(null)
    setEntityNameInput('')
    setEntityDescInput('')
    setEntityModalOpen(true)
  }
  const openEditEntityModal = (idx: number) => {
    if (!selectedOntology) return
    const ent = selectedOntology.entities[idx]
    setEditingEntityIdx(idx)
    setEntityNameInput(ent.name)
    setEntityDescInput(ent.description || '')
    setEntityModalOpen(true)
  }

  const saveEntityModal = (event: React.FormEvent) => {
    event.preventDefault()
    if (!selectedOntology || !entityNameInput.trim()) return
    const cleanName = entityNameInput.trim().replace(/\s+/g, '_')
    if (selectedOntology.entities.some((entity, index) => index !== editingEntityIdx && entity.name.toLowerCase() === cleanName.toLowerCase())) {
      notify('An entity with that name already exists.')
      return
    }
    const description = entityDescInput.trim()
    if (editingEntityIdx === null) {
      const count = selectedOntology.entities.length
      recordGraph({ ...selectedOntology, entities: [...selectedOntology.entities, {
        entity_id: `ent-${crypto.randomUUID()}`, name: cleanName, label: cleanName, description,
        position: { x: (count % 4) * 300 + 48, y: Math.floor(count / 4) * 116 + 48 },
        attributes: [{
          attribute_id: `attr-${crypto.randomUUID()}`, name: 'id', datatype: 'uuid',
          is_pk: true, is_primary_key: true, nullable: false, is_nullable: false,
        }],
      }] })
    } else {
      const oldName = selectedOntology.entities[editingEntityIdx].name
      recordGraph({
        ...selectedOntology,
        entities: selectedOntology.entities.map((entity, index) => index === editingEntityIdx
          ? { ...entity, name: cleanName, label: !entity.label || entity.label === oldName ? cleanName : entity.label, description }
          : entity),
        relationships: selectedOntology.relationships.map((relation) => ({
          ...relation,
          source_entity: relation.source_entity === oldName ? cleanName : relation.source_entity,
          source_entity_name: relation.source_entity_name === oldName ? cleanName : relation.source_entity_name,
          target_entity: relation.target_entity === oldName ? cleanName : relation.target_entity,
          target_entity_name: relation.target_entity_name === oldName ? cleanName : relation.target_entity_name,
        })),
      })
    }
    setEntityModalOpen(false)
  }

  function removeEntities(ids: string[]) {
    if (!selectedOntology || !ids.length) return
    const selected = new Set(ids)
    const removed = selectedOntology.entities.filter((entity, index) => selected.has(entity.entity_id || String(index)))
    const references = new Set(removed.flatMap((entity) => [entity.entity_id, entity.name].filter((value): value is string => !!value).map((value) => value.toLowerCase())))
    recordGraph({
      ...selectedOntology,
      entities: selectedOntology.entities.filter((entity, index) => !selected.has(entity.entity_id || String(index))),
      relationships: selectedOntology.relationships.filter((relationship) =>
        ![relationship.source_entity_id, relationship.source_entity, relationship.source_entity_name,
          relationship.target_entity_id, relationship.target_entity, relationship.target_entity_name]
          .some((value) => value && references.has(value.toLowerCase()))),
    })
    setSelectedEntityIds([])
  }

  function deleteEntity(index: number) {
    const entity = selectedOntology?.entities[index]
    if (entity) removeEntities([entity.entity_id || String(index)])
  }

  function deleteSelectedEntities() {
    removeEntities(selectedEntityIds)
    setBulkDeleteOpen(false)
  }

  const openAddAttributeModal = (entityIdx: number) => {
    setAttrModalEntityIdx(entityIdx)
    setAttrName('')
    setAttrType('string')
    setAttrIsPk(false)
    setAttrIsFk(false)
    setAttrNullable(true)
  }

  const saveAttributeModal = (event: React.FormEvent) => {
    event.preventDefault()
    if (attrModalEntityIdx === null || !selectedOntology || !attrName.trim()) return
    const entity = selectedOntology.entities[attrModalEntityIdx]
    const name = attrName.trim().replace(/\s+/g, '_')
    if (entity.attributes.some((attribute) => attribute.name.toLowerCase() === name.toLowerCase())) {
      notify('An attribute with that name already exists.')
      return
    }
    const attribute: OntologyAttribute = {
      attribute_id: `attr-${crypto.randomUUID()}`, name, datatype: attrType,
      is_pk: attrIsPk, is_primary_key: attrIsPk, is_fk: attrIsFk, is_foreign_key: attrIsFk,
      nullable: !attrIsPk && attrNullable, is_nullable: !attrIsPk && attrNullable,
    }
    recordGraph({
      ...selectedOntology,
      entities: selectedOntology.entities.map((item, index) => index === attrModalEntityIdx
        ? { ...item, attributes: [...item.attributes, attribute] } : item),
    })
    const cardId = entity.entity_id || String(attrModalEntityIdx)
    setExpandedCanvasCardIds((previous) => new Set(previous).add(cardId))
    setAttrModalEntityIdx(null)
  }

  const deleteAttribute = (entityIndex: number, attrIndex: number) => {
    if (!selectedOntology) return
    const entity = selectedOntology.entities[entityIndex]
    const attribute = entity.attributes[attrIndex]
    if (!attribute) return
    const refs = new Set([entity.entity_id, entity.name].filter(Boolean))
    recordGraph({
      ...selectedOntology,
      entities: selectedOntology.entities.map((item, index) => index === entityIndex
        ? { ...item, attributes: item.attributes.filter((_, index) => index !== attrIndex) } : item),
      relationships: selectedOntology.relationships.map((relation) => {
        const next = { ...relation }
        for (const side of ['source', 'target'] as const) {
          if (![next[`${side}_entity_id`], next[`${side}_entity_name`], next[`${side}_entity`]].some((ref) => refs.has(ref))) continue
          if (next[`${side}_attribute_name`] === attribute.name) next[`${side}_attribute_name`] = undefined
          if (next[`${side}_attribute`] === attribute.name) next[`${side}_attribute`] = undefined
        }
        return next
      }),
    })
  }

  const openAddRelationshipModal = () => {
    if (!selectedOntology || selectedOntology.entities.length < 2) {
      notify('Add at least 2 entities first')
      return
    }
    setRelSource(selectedOntology.entities[0].name)
    setRelTarget(selectedOntology.entities[1].name)
    setRelCardinality('1:N')
    setRelLabel('has')
    setRelDescription('')
    setEditingRel(null)
    setRelModalOpen(true)
  }

  const openEditRelationship = (index: number) => {
    const graph = selectedOntology
    const relation = graph?.relationships[index]
    if (!graph || !relation) return
    const resolve = (...refs: (string | undefined)[]) => graph.entities.find(entity =>
      refs.some(ref => ref && [entity.entity_id, entity.name].some(value => value?.toLowerCase() === ref.toLowerCase())),
    )?.name ?? ''
    setEditingRel({ ontologyId: graph.ontology_version_id, id: relation.relationship_id, index })
    setRelSource(resolve(relation.source_entity_id, relation.source_entity_name, relation.source_entity))
    setRelTarget(resolve(relation.target_entity_id, relation.target_entity_name, relation.target_entity))
    setRelCardinality(({ ONE_TO_ONE: '1:1', ONE_TO_MANY: '1:N', MANY_TO_ONE: 'N:1', MANY_TO_MANY: 'N:M' } as Record<string, string>)[relation.cardinality] ?? (relation.cardinality || '1:N'))
    setRelLabel(relation.label || relation.name || '')
    setRelDescription(relation.description ?? '')
    setRelModalOpen(true)
  }

  const saveRelationshipModal = (event: React.FormEvent) => {
    event.preventDefault()
    if (!selectedOntology || !relSource || !relTarget) return
    const source = selectedOntology.entities.find((entity) => entity.name === relSource)
    const target = selectedOntology.entities.find((entity) => entity.name === relTarget)
    if (!source || !target) return
    const label = relLabel.trim() || 'references'
    const relations = selectedOntology.relationships
    const index = editingRel?.id ? relations.findIndex(relation => relation.relationship_id === editingRel.id) : editingRel?.index ?? -1
    const existing = relations[index]
    if (editingRel && (editingRel.ontologyId !== selectedOntology.ontology_version_id || !existing)) {
      notify('This relationship changed. Reopen it from the graph.')
      setRelModalOpen(false)
      return
    }
    const name = existing?.name || `${relSource}_${label}_${relTarget}`
    if (relations.some((relation, current) => current !== index && relation.name?.toLowerCase() === name.toLowerCase())) {
      notify('This relationship already exists.')
      return
    }
    const relationship = {
        ...existing,
        relationship_id: existing?.relationship_id || `rel-${crypto.randomUUID()}`, name, label,
        source_entity: relSource, source_entity_name: relSource, source_entity_id: source.entity_id,
        target_entity: relTarget, target_entity_name: relTarget, target_entity_id: target.entity_id,
        cardinality: relCardinality, relation_type: existing?.relation_type || 'ASSOCIATION',
        description: relDescription.trim(),
        ...(existing && ![existing.source_entity_id, existing.source_entity_name, existing.source_entity].some(ref => ref && (ref === source.entity_id || ref === source.name))
          ? { source_attribute: undefined, source_attribute_name: undefined } : {}),
        ...(existing && ![existing.target_entity_id, existing.target_entity_name, existing.target_entity].some(ref => ref && (ref === target.entity_id || ref === target.name))
          ? { target_attribute: undefined, target_attribute_name: undefined } : {}),
    }
    recordGraph({
      ...selectedOntology,
      relationships: editingRel ? relations.map((relation, current) => current === index ? relationship : relation) : [...relations, relationship],
    })
    setRelModalOpen(false)
  }

  const deleteRelationship = (index: number) => {
    if (!selectedOntology) return
    recordGraph({ ...selectedOntology, relationships: selectedOntology.relationships.filter((_, current) => current !== index) })
  }

  const filteredOntologies = ontologies.filter(
    (o) =>
      o.name.toLowerCase().includes(registrySearch.trim().toLowerCase()) ||
      (o.version_tag || '').toLowerCase().includes(registrySearch.trim().toLowerCase()) ||
      (o.domain || '').toLowerCase().includes(registrySearch.toLowerCase()) ||
      o.ontology_version_id
        .toLowerCase()
        .includes(registrySearch.toLowerCase())
  )

  const toggleEntityExpand = (id: string) => {
    setExpandedEntityIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const listPage = useListPage(filteredOntologies, JSON.stringify([projectId, registrySearch]))
  const entityRows = useMemo(() => {
    if (activeTab !== 'table' || !selectedOntology) return []
    const words = entitySearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return selectedOntology.entities.flatMap((ent, idx) => {
      const text = [ent.name, ent.label, ent.category, ent.description, ...ent.attributes.flatMap((attr) =>
        [attr.name, attr.label, attr.datatype, attr.description])].join(' ').toLowerCase()
      return words.every((word) => text.includes(word)) ? [{ ent, idx }] : []
    })
  }, [activeTab, selectedOntology, entitySearch])
  const relationshipRows = useMemo(() => {
    if (activeTab !== 'relationships' || !selectedOntology) return []
    const byId = new Map(selectedOntology.entities.flatMap((entity) =>
      entity.entity_id ? [[entity.entity_id, entity.name] as const] : []))
    const words = relationshipSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return selectedOntology.relationships.flatMap((rel, idx) => {
      const src = (rel.source_entity_id && byId.get(rel.source_entity_id)) || rel.source_entity_name || rel.source_entity || '—'
      const tgt = (rel.target_entity_id && byId.get(rel.target_entity_id)) || rel.target_entity_name || rel.target_entity || '—'
      const text = [rel.name, rel.label, rel.description, rel.cardinality, rel.relation_type, src, tgt,
        rel.source_attribute_name, rel.target_attribute_name].join(' ').toLowerCase()
      return words.every((word) => text.includes(word)) ? [{ rel, idx, src, tgt }] : []
    })
  }, [activeTab, selectedOntology, relationshipSearch])
  const entityPage = useListPage(entityRows, JSON.stringify([version_id, entitySearch]))
  const relationshipPage = useListPage(relationshipRows, JSON.stringify([version_id, relationshipSearch]))

  return (
    <div
      className="studio-workbench relative w-full overflow-hidden text-foreground antialiased"
      data-detail={viewMode === 'builder'}
      style={{ backgroundColor: SURFACE, fontFamily: FONT_STACK }}
    >
      {/* Toast */}
      {toast && (
        <div className="fixed bottom-5 left-1/2 z-50 -translate-x-1/2 flex items-center gap-2 rounded-full border border-border bg-slate-900 px-3.5 py-1.5 text-[12px] font-medium text-white shadow-lg">
          <Check className="h-3.5 w-3.5 text-muted-foreground" strokeWidth={2.25} />
          <span>{toast}</span>
        </div>
      )}

      {/* ── REGISTRY ───────────────────────────────────────── */}
      {viewMode === 'registry' && (
        <div className="h-full overflow-y-auto">
          <div className="w-full min-w-0 space-y-4 py-5 sm:py-7">
            <h1 className="text-2xl font-semibold tracking-tight">Ontology registry</h1>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative max-w-sm flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  strokeWidth={1.75}
                />
                <input
                  type="text"
                  value={registrySearch}
                  onChange={(e) => setRegistrySearch(e.target.value)}
                  aria-label="Search ontologies"
                  placeholder="Search name, domain, or version…"
                  className="h-8.5 w-full rounded-lg border border-border bg-background pl-8.5 pr-3 text-[12.5px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-border"
                />
              </div>
              <button type="button" className="studio-utility" aria-label="Refresh ontologies" onClick={() => void loadOntologies()}>
                <RefreshCw size={15} className={loadingList ? 'animate-spin' : ''} />
              </button>
              <Link to="/ontology/new" className="studio-utility inline-flex items-center gap-2 text-primary"><Plus size={15} /> New ontology</Link>
            </div>

            {listError && (
              <div className="mt-4 flex items-center gap-2 rounded-xl border border-border bg-background px-3.5 py-2.5 text-[12.5px] text-foreground shadow-xs">
                <AlertCircle className="h-4 w-4 shrink-0 text-foreground" />
                <span>{listError}</span>
              </div>
            )}

            <div className="mt-4">
              {loadingList ? (
                <WorkspaceLoading label="Loading ontology registry…" />
              ) : filteredOntologies.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-border bg-background py-16 text-center">
                  <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted">
                    <Network
                      className="h-4.5 w-4.5 text-muted-foreground"
                      strokeWidth={1.75}
                    />
                  </div>
                  <h3 className="mt-3 text-[13.5px] font-medium text-foreground">
                    {registrySearch.trim() ? "No ontologies match your search" : "No ontologies yet"}
                  </h3>
                  <p className="mx-auto mt-1 max-w-xs text-[12.5px] text-muted-foreground">
                    {registrySearch.trim() ? "Try another name, domain, or version." : "Create an ontology to define entities and relationships."}
                  </p>
                  <Link
                    to="/ontology/new"
                    className="mt-4 inline-flex h-8.5 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-[12.5px] font-medium text-white shadow-xs transition-colors hover:bg-slate-800"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2.25} />
                    New Ontology
                  </Link>
                </div>
              ) : (
                <div className="studio-panel">
                  <div className="studio-project-table-scroll">
                    <table className="studio-project-table">
                      <thead><tr><th scope="col">Ontology</th><th scope="col">Version</th><th scope="col">Domain</th><th scope="col">Entities</th><th scope="col">Relations</th><th scope="col">Actions</th></tr></thead>
                      <tbody>
                        {listPage.items.map((ont) => (
                          <tr key={ont.ontology_version_id}>
                            <td><button type="button" className="studio-project-name text-left" onClick={() => openBuilder(ont)}>{ont.name}</button></td>
                            <td>{ont.version_tag || '1.0.0'}</td>
                            <td>{ont.domain || '—'}</td>
                            <td>{ont.entities?.length || 0}</td>
                            <td>{ont.relationships?.length || 0}</td>
                            <td><div className="flex items-center gap-2">
                              <Link to="/ontology" search={{ version_id: ont.ontology_version_id }} className="studio-utility" aria-label={`Open ontology ${ont.name}`}>Open ontology <ArrowRight size={13} /></Link>
                              <button type="button" className="studio-utility" aria-label={`Delete ${ont.name}`} onClick={() => setDeleteTarget(ont)}><Trash2 size={14} /></button>
                            </div></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <ListPagination page={listPage} />
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── BUILDER ────────────────────────────────────────── */}
      {viewMode === 'builder' && (
        <div className="studio-panel studio-ontology-builder relative flex h-full w-full flex-col overflow-hidden">
          {detailError ? (
            <div className="space-y-3 p-6">
              <p role="alert" className="text-destructive">{detailError}</p>
              <Link to="/ontology" search={{}} className="studio-utility">Back to ontology registry</Link>
            </div>
          ) : loadingOnt || !selectedOntology ? (
            <WorkspaceLoading label="Loading ontology builder…" layout="inspector" embedded />
          ) : (
            <>
              {/* Top bar */}
              <div className="studio-builder-toolbar">
                <div className="flex min-w-0 items-center gap-2.5">
                  <button
                    type="button"
                    onClick={async () => {
                      if (pendingGraph.current) await handleSaveOntology()
                      setIsAgentOpen(false)
                      void navigate({ to: '/ontology', search: {} })
                    }}
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    title="Back to registry"
                    aria-label="Back to ontology registry"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" strokeWidth={2} />
                  </button>
                  <button type="button" onClick={() => setMetadataOpen(true)} disabled={applyingGraph}
                    className="truncate text-[13.5px] font-semibold text-foreground hover:text-primary"
                    title="Edit ontology name and use case">
                    {selectedOntology.name}
                  </button>
                  <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    v{selectedOntology.version_tag}
                  </span>
                </div>

                <div className="studio-builder-actions">
                  <div className="studio-builder-views" aria-label="Builder view">
                    {(
                      [
                        { id: 'graph', label: 'Canvas', icon: Network },
                        { id: 'table', label: 'Entities', icon: Table2 },
                        {
                          id: 'relationships',
                          label: 'Relationships',
                          icon: GitBranch,
                        },
                      ] as const
                    ).map((tab) => {
                      const active = activeTab === tab.id
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setActiveTab(tab.id)}
                          aria-pressed={active}
                          className="studio-builder-view"
                        >
                          <tab.icon className="h-3 w-3" strokeWidth={2} />
                          {tab.label}
                        </button>
                      )
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={openCreateEntityModal}
                    disabled={applyingGraph}
                    className="flex h-7.5 items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2} />
                    Entity
                  </button>
                  <button
                    type="button"
                    onClick={openAddRelationshipModal}
                    disabled={applyingGraph}
                    className="flex h-7.5 items-center gap-1 rounded-lg px-2.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <Link2 className="h-3.5 w-3.5" strokeWidth={2} />
                    Relation
                  </button>
                  <span role="status" className="flex items-center gap-1 px-1 text-[11px] text-muted-foreground" title={saveError?.message}>
                    {saving && <Loader2 size={13} className="animate-spin" />}
                    {saving ? 'Syncing…' : saveError ? 'Sync paused' : dirty ? 'Autosaving…' : 'Synced'}
                  </span>
                  <div className="mx-1 h-4 w-px bg-border" />
                  <button
                    type="button"
                    onClick={() => setIsAgentOpen(true)}
                    aria-expanded={isAgentOpen}
                    className="studio-architect-button"
                  >
                    <Workflow size={15} aria-hidden="true" /> {ARCHITECT_NAME}
                  </button>
                </div>
              </div>
              {saveError && <p className="px-3 py-1.5 text-xs text-destructive" role="alert">
                Autosave paused. {saveError.message}{saveError.retry ? ' Retrying automatically.' : ''}
              </p>}

              <div className="relative flex flex-1 min-h-0 overflow-hidden">
                <div className="relative flex h-full min-w-0 flex-1 flex-col overflow-hidden" inert={applyingGraph}>
                  {/* ── CANVAS ── */}
                  {activeTab === 'graph' && (
                    <div
                      ref={canvasRef}
                      tabIndex={0}
                      aria-label="Ontology graph canvas. H selects Hand, M selects Move. Control or Command A selects all."
                      onKeyDown={canvasShortcut}
                      onCopy={(event) => {
                        if (window.getSelection()?.toString()) return
                        const text = selectedGraphText()
                        if (!text) return
                        event.preventDefault()
                        event.clipboardData.setData('text/plain', text)
                        clipboardOffset.current = 0
                        notify('Graph selection copied')
                      }}
                      onPaste={(event) => {
                        if ((event.target as HTMLElement).closest('input, textarea, [contenteditable="true"]')) return
                        const text = event.clipboardData.getData('text/plain')
                        if (!text) return
                        event.preventDefault()
                        pasteGraph(text)
                      }}
                      onPointerDown={handleCanvasPointerDown}
                      onPointerMove={handleCanvasPointerMove}
                      onPointerUp={handleCanvasPointerUp}
                      onPointerCancel={handleCanvasPointerUp}
                      style={{
                        '--graph-grid-size': `${GRID_BASE * zoom}px`,
                        '--graph-grid-x': `${pan.x % (GRID_BASE * zoom)}px`,
                        '--graph-grid-y': `${pan.y % (GRID_BASE * zoom)}px`,
                      } as React.CSSProperties}
                      className={`studio-graph-canvas relative flex-1 select-none touch-none overflow-hidden ${
                        canvasTool === 'hand'
                          ? isPanning
                            ? 'cursor-grabbing'
                            : 'cursor-grab'
                          : 'cursor-default'
                      }`}
                    >
                      <div className="studio-graph-status" aria-live="polite">
                        <Network size={15} aria-hidden="true" />
                        <span>
                          {selectedOntology.entities.length} {selectedOntology.entities.length === 1 ? 'entity' : 'entities'}
                          <span aria-hidden="true"> · </span>
                          {selectedOntology.relationships.length} {selectedOntology.relationships.length === 1 ? 'relationship' : 'relationships'}
                        </span>
                        {!!selectedEntityIds.length && <strong>{selectedEntityIds.length} selected</strong>}
                        {selectedEntityIds.length > 1 && <button type="button" className="studio-graph-delete" onClick={() => setBulkDeleteOpen(true)} disabled={saving}><Trash2 size={14} /> Delete selected</button>}
                      </div>
                      <div role="group" aria-label="Graph canvas controls" className="studio-panel studio-graph-dock">
                        <button type="button" className="studio-canvas-tool" title="Copy selected entities (Ctrl/Cmd+C)" aria-label="Copy selected entities" disabled={!selectedEntityIds.length}
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(selectedGraphText())
                              clipboardOffset.current = 0
                              notify('Graph selection copied')
                            } catch { notify('Focus the graph and use Ctrl/Cmd+C to copy.') }
                          }}><Copy size={14} /></button>
                        <button type="button" className="studio-canvas-tool" title="Paste entities (Ctrl/Cmd+V)" aria-label="Paste entities" disabled={saving}
                          onClick={async () => {
                            try { pasteGraph(await navigator.clipboard.readText()) }
                            catch { notify('Focus the graph and use Ctrl/Cmd+V to paste.') }
                          }}><ClipboardPaste size={14} /></button>
                        <div className="studio-graph-modes">
                          <button
                            type="button"
                            onClick={() => setCanvasTool('hand')}
                            title="Hand tool (H)"
                            aria-label="Hand tool"
                            aria-keyshortcuts="H"
                            aria-pressed={canvasTool === 'hand'}
                            className="studio-canvas-tool"
                          >
                            <Hand className="h-3 w-3" strokeWidth={2} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setCanvasTool('select')}
                            title="Move and select (M)"
                            aria-label="Move and select"
                            aria-keyshortcuts="M"
                            aria-pressed={canvasTool === 'select'}
                            className="studio-canvas-tool"
                          >
                            <MousePointer2
                              className="h-3 w-3"
                              strokeWidth={2}
                            />
                          </button>
                        </div>

                        <div className="mx-1 h-4 w-px bg-border" />

                        <button
                          type="button"
                          onClick={() => zoomAtCenter(0.87)}
                          className="flex h-6.5 w-6.5 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          title="Zoom out (Ctrl -)"
                        >
                          <ZoomOut className="h-3 w-3" strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          onClick={() => zoomAtCenter(1 / zoom)}
                          className="min-w-[42px] px-1 text-center text-[10.5px] tabular-nums text-foreground hover:text-foreground"
                          title="Reset zoom (Ctrl 0)"
                        >
                          {Math.round(zoom * 100)}%
                        </button>
                        <button
                          type="button"
                          onClick={() => zoomAtCenter(1.15)}
                          className="flex h-6.5 w-6.5 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          title="Zoom in (Ctrl +)"
                        >
                          <ZoomIn className="h-3 w-3" strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          onClick={handleFitView}
                          className="flex h-6.5 w-6.5 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          title="Fit to screen"
                        >
                          <Maximize2 className="h-3 w-3" strokeWidth={2} />
                        </button>

                        <div className="mx-1 h-4 w-px bg-border" />

                        <button
                          type="button"
                          onClick={toggleAllCanvasCards}
                          className="flex h-6.5 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          title={
                            expandedCanvasCardIds.size > 0
                              ? 'Collapse all entities'
                              : 'Expand all entities'
                          }
                        >
                          {expandedCanvasCardIds.size > 0 ? (
                            <>
                              <ChevronsDownUp
                                className="h-3 w-3"
                                strokeWidth={2}
                              />
                              Collapse
                            </>
                          ) : (
                            <>
                              <ChevronsUpDown
                                className="h-3 w-3"
                                strokeWidth={2}
                              />
                              Expand
                            </>
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={handleAutoLayout}
                          className="flex h-6.5 items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                          title="Auto-arrange grid"
                        >
                          <LayoutGrid className="h-3 w-3" strokeWidth={2} />
                          Arrange
                        </button>

                        <button
                          type="button"
                          onClick={() => setShowMinimap((v) => !v)}
                          aria-pressed={showMinimap}
                          className="studio-canvas-tool"
                          title="Toggle minimap"
                        >
                          <MapIcon className="h-3 w-3" strokeWidth={2} />
                        </button>
                      </div>

                      {showMinimap && selectedOntology.entities.length > 0 && (
                        <Minimap
                          entities={selectedOntology.entities}
                          selectedEntityIds={selectedEntityIds}
                          getEntityPos={getEntityPos}
                          getCardHeight={getCardHeight}
                          pan={pan}
                          zoom={zoom}
                          canvasRef={canvasRef}
                          onPanChange={setPan}
                          onClose={() => setShowMinimap(false)}
                        />
                      )}

                      {selectionBox && canvasRef.current && (
                        <div
                          style={{
                            left:
                              Math.min(
                                selectionBox.startX,
                                selectionBox.currentX
                              ) -
                              canvasRef.current.getBoundingClientRect().left,
                            top:
                              Math.min(
                                selectionBox.startY,
                                selectionBox.currentY
                              ) -
                              canvasRef.current.getBoundingClientRect().top,
                            width: Math.abs(
                              selectionBox.currentX - selectionBox.startX
                            ),
                            height: Math.abs(
                              selectionBox.currentY - selectionBox.startY
                            ),
                          }}
                          className="studio-graph-selection pointer-events-none absolute z-30"
                        />
                      )}

                      {selectedOntology.entities.length === 0 ? (
                        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
                          <div className="studio-panel studio-graph-empty pointer-events-auto">
                            <span className="studio-graph-empty-mark"><Network size={26} strokeWidth={1.6} /></span>
                            <h3 className="mt-4 text-xl font-semibold text-foreground">
                              Start with an entity
                            </h3>
                            <p className="mt-2 text-[13px] text-muted-foreground">
                              Add an entity or ask {ARCHITECT_NAME} to draft your first graph changes.
                            </p>
                            <div className="mt-4 flex items-center justify-center gap-2">
                              <button
                                type="button"
                                onClick={openCreateEntityModal}
                                className="flex h-8 items-center gap-1 rounded-lg border border-border bg-background px-3 text-[12px] font-medium text-foreground hover:bg-muted"
                              >
                                <Plus className="h-3 w-3" strokeWidth={2.25} />
                                Add entity
                              </button>
                              <button
                                type="button"
                                onClick={() => setIsAgentOpen(true)}
                                className="studio-architect-button"
                              >
                                <Workflow size={15} aria-hidden="true" /> Ask AI
                              </button>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div
                          style={{
                            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
                            transformOrigin: '0 0',
                            willChange: 'transform',
                          }}
                          className="pointer-events-none relative h-[4000px] w-[4000px]"
                        >
                          <svg
                            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
                            aria-hidden
                          >
                            <defs>
                              <marker
                                id="arrow"
                                markerWidth="7"
                                markerHeight="7"
                                refX="6"
                                refY="3.5"
                                orient="auto"
                              >
                                <path
                                  d="M 0 0.5 L 6.5 3.5 L 0 6.5 z"
                                  fill="var(--graph-edge)"
                                />
                              </marker>
                            </defs>
                            {selectedOntology.relationships.map(
                              (rel, rIdx) => {
                                const srcRef =
                                  rel.source_entity_id ||
                                  rel.source_entity_name ||
                                  ''
                                const tgtRef =
                                  rel.target_entity_id ||
                                  rel.target_entity_name ||
                                  ''
                                const findEntity = (ref: string) => {
                                  if (!ref) return undefined
                                  const c = String(ref).trim().toLowerCase()
                                  return selectedOntology.entities.find(
                                    (e) =>
                                      (e.name &&
                                        e.name.trim().toLowerCase() === c) ||
                                      (e.entity_id &&
                                        e.entity_id.trim().toLowerCase() === c)
                                  )
                                }
                                const src = findEntity(srcRef) ?? findEntity(rel.source_entity_name || rel.source_entity || '')
                                const tgt = findEntity(tgtRef) ?? findEntity(rel.target_entity_name || rel.target_entity || '')
                                if (!src || !tgt) return null
                                const sIdx =
                                  selectedOntology.entities.indexOf(src)
                                const tIdx =
                                  selectedOntology.entities.indexOf(tgt)
                                const sPos = getEntityPos(
                                  src,
                                  sIdx >= 0 ? sIdx : 0
                                )
                                const tPos = getEntityPos(
                                  tgt,
                                  tIdx >= 0 ? tIdx : 0
                                )
                                const sH = getCardHeight(
                                  src,
                                  sIdx >= 0 ? sIdx : 0
                                )
                                const tH = getCardHeight(
                                  tgt,
                                  tIdx >= 0 ? tIdx : 0
                                )

                                let x1, y1, x2, y2
                                const self = src === tgt
                                const horizontal = Math.abs(tPos.x - sPos.x) >= CARD_W - 20
                                if (self) {
                                  x1 = x2 = sPos.x + CARD_W
                                  y1 = sPos.y + 16
                                  y2 = sPos.y + 36
                                } else if (tPos.x >= sPos.x + CARD_W - 20) {
                                  x1 = sPos.x + CARD_W
                                  y1 = sPos.y + Math.min(22, sH / 2)
                                  x2 = tPos.x
                                  y2 = tPos.y + Math.min(22, tH / 2)
                                } else if (sPos.x >= tPos.x + CARD_W - 20) {
                                  x1 = sPos.x
                                  y1 = sPos.y + Math.min(22, sH / 2)
                                  x2 = tPos.x + CARD_W
                                  y2 = tPos.y + Math.min(22, tH / 2)
                                } else if (tPos.y > sPos.y) {
                                  x1 = sPos.x + CARD_W / 2
                                  y1 = sPos.y + sH
                                  x2 = tPos.x + CARD_W / 2
                                  y2 = tPos.y
                                } else {
                                  x1 = sPos.x + CARD_W / 2
                                  y1 = sPos.y
                                  x2 = tPos.x + CARD_W / 2
                                  y2 = tPos.y + tH
                                }

                                const midX = self ? x1 + 51 : (x1 + x2) / 2
                                const midY = (y1 + y2) / 2
                                let d = ''
                                if (self) {
                                  d = `M ${x1} ${y1} C ${x1 + 65} ${y1 - 20}, ${x2 + 65} ${y2 + 20}, ${x2} ${y2}`
                                } else if (horizontal) {
                                  const dx = Math.max(
                                    40,
                                    Math.abs(x2 - x1) * 0.45
                                  )
                                  d = `M ${x1} ${y1} C ${
                                    tPos.x >= sPos.x ? x1 + dx : x1 - dx
                                  } ${y1}, ${
                                    tPos.x >= sPos.x ? x2 - dx : x2 + dx
                                  } ${y2}, ${x2} ${y2}`
                                } else {
                                  const dy = Math.max(
                                    40,
                                    Math.abs(y2 - y1) * 0.45
                                  )
                                  d = `M ${x1} ${y1} C ${x1} ${
                                    tPos.y > sPos.y ? y1 + dy : y1 - dy
                                  }, ${x2} ${
                                    tPos.y > sPos.y ? y2 - dy : y2 + dy
                                  }, ${x2} ${y2}`
                                }

                                const edgeLabel = rel.label || rel.name || rel.cardinality || ''
                                const badgeText = edgeLabel.length > 24 ? `${edgeLabel.slice(0, 23)}…` : edgeLabel
                                const highlighted = selectedEntityIds.includes(src.entity_id || String(sIdx))
                                  || selectedEntityIds.includes(tgt.entity_id || String(tIdx))
                                const badgeW = Math.max(
                                  54,
                                  badgeText.length * 6.2 + 16
                                )

                                return (
                                  <g
                                    className="studio-graph-edge outline-offset-2 focus-visible:outline-primary"
                                    role="button"
                                    tabIndex={0}
                                    aria-label={`Edit relationship ${edgeLabel} from ${src.name} to ${tgt.name}`}
                                    onPointerDown={(event) => event.stopPropagation()}
                                    onClick={(event) => { event.stopPropagation(); openEditRelationship(rIdx) }}
                                    onKeyDown={(event) => {
                                      if (event.key !== 'Enter' && event.key !== ' ') return
                                      event.preventDefault()
                                      event.stopPropagation()
                                      openEditRelationship(rIdx)
                                    }}
                                    data-highlighted={highlighted}
                                    key={
                                      rel.relationship_id ||
                                      `${sIdx}-${tIdx}-${rIdx}`
                                    }
                                  >
                                    <title>{`Edit ${src.name} → ${tgt.name}`}</title>
                                    <path d={d} fill="none" stroke="transparent" strokeWidth={16} style={{ pointerEvents: 'stroke' }} className="cursor-pointer" />
                                    <path
                                      d={d}
                                      fill="none"
                                      stroke="var(--graph-edge-halo)"
                                      strokeWidth={5}
                                      strokeLinecap="round"
                                    />
                                    <path
                                      d={d}
                                      fill="none"
                                      stroke="var(--graph-edge-ink)"
                                      strokeWidth={highlighted ? 2.25 : 1.5}
                                      strokeDasharray={
                                        rel.cardinality?.includes('N:M')
                                          ? '3 3'
                                          : undefined
                                      }
                                      markerEnd="url(#arrow)"
                                    />
                                    {!!badgeText && <g
                                      className="pointer-events-auto cursor-pointer"
                                      transform={`translate(${midX}, ${midY})`}
                                    >
                                      <rect
                                        x={-badgeW / 2}
                                        y={-9}
                                        width={badgeW}
                                        height={18}
                                        rx={6}
                                        fill="var(--color-background)"
                                        stroke="var(--graph-edge-ink)"
                                        strokeWidth={1}
                                      />
                                      <text
                                        textAnchor="middle"
                                        dominantBaseline="central"
                                        fontSize={9.5}
                                        fontFamily={FONT_STACK}
                                        fill="var(--graph-edge-label)"
                                        fontWeight={500}
                                      >
                                        {badgeText}
                                      </text>
                                    </g>}
                                  </g>
                                )
                              }
                            )}
                          </svg>

                          {selectedOntology.entities.map((ent, idx) => {
                            const entId = ent.entity_id || String(idx)
                            const pos = getEntityPos(ent, idx)
                            const isDragging = draggingEntityIdx === idx
                            const isSelected = selectedEntityIds.includes(entId)
                            const isCardExpanded =
                              expandedCanvasCardIds.has(entId)
                            const attrCount = (ent.attributes || []).length

                            return (
                              <div
                                key={entId}
                                onPointerDown={(e) =>
                                  handleEntityPointerDown(e, idx)
                                }
                                onPointerMove={handleEntityPointerMove}
                                onPointerUp={handleEntityPointerUp}
                                onPointerCancel={handleEntityPointerUp}
                                style={{
                                  transform: `translate(${pos.x}px, ${pos.y}px)`,
                                  width: CARD_W,
                                }}
                                data-category={entityTone(ent.category)}
                                className={`pointer-events-auto absolute top-0 left-0 overflow-hidden studio-entity-tile transition-shadow
                                  ${isSelected || isDragging ? 'z-30' : 'z-10'}
                                  ${isSelected ? 'studio-entity-selected' : ''}
                                  ${isDragging ? 'cursor-grabbing studio-entity-dragging' : 'cursor-grab'}`}
                              >
                                <div
                                  className="studio-graph-node-header group"
                                >
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        toggleCanvasCardExpand(entId)
                                      }}
                                      className="studio-graph-node-icon"
                                      aria-expanded={isCardExpanded}
                                      title={
                                        isCardExpanded ? 'Minimize' : 'Expand'
                                      }
                                    >
                                      {isCardExpanded ? (
                                        <ChevronDown
                                          className="h-3.5 w-3.5"
                                          strokeWidth={2}
                                        />
                                      ) : (
                                        <ChevronRight
                                          className="h-3.5 w-3.5"
                                          strokeWidth={2}
                                        />
                                      )}
                                    </button>
                                    <div className="min-w-0">
                                      <button type="button" onClick={() => openEditEntityModal(idx)} title={`Edit ${ent.name}`}
                                        className="block max-w-full truncate text-left text-[13px] font-semibold text-foreground hover:text-primary">
                                        {ent.name}
                                      </button>
                                      {ent.category && <div className="truncate text-[10px] text-muted-foreground">{ent.category}</div>}
                                    </div>
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1">
                                    <span className="studio-graph-field-count" title={`${attrCount} attributes`}>
                                      {attrCount}
                                    </span>
                                    <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100">
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          openAddAttributeModal(idx)
                                        }}
                                        className="studio-graph-node-action"
                                        title="Add attribute"
                                      >
                                        <Plus
                                          className="h-3 w-3"
                                          strokeWidth={2.25}
                                        />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          deleteEntity(idx)
                                        }}
                                        className="studio-graph-node-action"
                                        title="Delete entity"
                                      >
                                        <X
                                          className="h-3 w-3"
                                          strokeWidth={2.25}
                                        />
                                      </button>
                                    </div>
                                  </div>
                                </div>

                                {isCardExpanded && (
                                  <div className="max-h-[168px] overflow-y-auto">
                                    {attrCount === 0 ? (
                                      <div className="grid h-11 place-items-center text-[11px] text-muted-foreground">
                                        No attributes
                                      </div>
                                    ) : (
                                      ent.attributes.map((attr, aIdx) => (
                                        <div
                                          key={`${attr.name}-${aIdx}`}
                                          className="studio-graph-field group/row"
                                        >
                                          <div className="flex min-w-0 items-center gap-1.5">
                                            {attr.is_primary_key || attr.is_pk ? (
                                              <span className="shrink-0 rounded bg-slate-900 px-1 py-0 text-[8.5px] font-semibold text-white">
                                                PK
                                              </span>
                                            ) : attr.is_foreign_key || attr.is_fk ? (
                                              <span className="shrink-0 rounded border border-border bg-muted px-1 py-0 text-[8.5px] font-medium text-foreground">
                                                FK
                                              </span>
                                            ) : (
                                              <span className="w-5 shrink-0" />
                                            )}
                                            <span className="truncate text-foreground">
                                              {attr.name}
                                            </span>
                                          </div>
                                          <div className="flex shrink-0 items-center gap-1.5">
                                            <span className="text-[9.5px] text-muted-foreground">
                                              {attr.datatype}
                                            </span>
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation()
                                                deleteAttribute(idx, aIdx)
                                              }}
                                              className="hidden text-muted-foreground hover:text-foreground group-hover/row:inline-flex"
                                              title="Remove attribute"
                                            >
                                              <Minus
                                                className="h-2.5 w-2.5"
                                                strokeWidth={2.5}
                                              />
                                            </button>
                                          </div>
                                        </div>
                                      ))
                                    )}
                                  </div>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* ── ENTITIES TABLE (collapsible) ── */}
                  {activeTab === 'table' && (
                    <div className="flex-1 overflow-y-auto">
                      <div className="mx-auto max-w-5xl space-y-2.5 p-6">
                        <GraphListSearch label="Entities" value={entitySearch} onChange={setEntitySearch}
                          placeholder="Search names, categories, or attributes" />
                        {entityPage.total === 0 && (
                          <div className="rounded-2xl border border-dashed border-border bg-background py-16 text-center text-[12.5px] text-muted-foreground">
                            {entitySearch.trim() ? 'No entities match your search.' : 'No entities defined.'}
                          </div>
                        )}
                        {entityPage.items.map(({ ent, idx }) => {
                          const id = ent.entity_id || String(idx)
                          const open = expandedEntityIds.has(id)
                          const attrCount = (ent.attributes || []).length
                          return (
                            <div
                              key={id}
                              className="studio-panel studio-entity-list-item overflow-hidden"
                              data-category={entityTone(ent.category)}
                            >
                              <div className="flex items-center justify-between gap-3 px-4 py-3">
                                <button
                                  type="button"
                                  onClick={() => toggleEntityExpand(id)}
                                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                >
                                  {open ? (
                                    <ChevronDown
                                      className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                      strokeWidth={2}
                                    />
                                  ) : (
                                    <ChevronRight
                                      className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                      strokeWidth={2}
                                    />
                                  )}
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                      <span className="truncate text-[12.5px] font-medium text-foreground">
                                        {ent.name}
                                      </span>
                                      <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0 text-[10px] text-muted-foreground">
                                        {attrCount} attr
                                      </span>
                                    </div>
                                    {ent.description && (
                                      <div className="truncate text-[12px] text-muted-foreground">
                                        {ent.description}
                                      </div>
                                    )}
                                  </div>
                                </button>
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openAddAttributeModal(idx)
                                    }}
                                    className="flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                  >
                                    <Plus
                                      className="h-3 w-3"
                                      strokeWidth={2.25}
                                    />
                                    Attribute
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      deleteEntity(idx)
                                    }}
                                    className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                  >
                                    <Trash2
                                      className="h-3.5 w-3.5"
                                      strokeWidth={1.75}
                                    />
                                  </button>
                                </div>
                              </div>

                              {open && (
                                <div className="border-t border-border">
                                  <table className="w-full text-left text-[12px]">
                                    <thead>
                                      <tr className="bg-muted text-[10px] uppercase tracking-wider text-muted-foreground">
                                        <th className="px-4 py-2 font-medium">
                                          Attribute
                                        </th>
                                        <th className="px-4 py-2 font-medium">
                                          Type
                                        </th>
                                        <th className="px-4 py-2 font-medium">
                                          Key
                                        </th>
                                        <th className="px-4 py-2 font-medium">
                                          Nullable
                                        </th>
                                        <th className="px-4 py-2"></th>
                                      </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border">
                                      {(ent.attributes || []).map(
                                        (attr, aIdx) => (
                                          <tr
                                            key={`${attr.name}-${aIdx}`}
                                            className="group hover:bg-muted"
                                          >
                                            <td className="px-4 py-2 text-foreground">
                                              {attr.name}
                                            </td>
                                            <td className="px-4 py-2 text-muted-foreground">
                                              {attr.datatype}
                                            </td>
                                            <td className="px-4 py-2">
                                              {attr.is_pk ? (
                                                <span className="rounded bg-slate-900 px-1.5 py-0.5 text-[9.5px] font-medium text-white">
                                                  PK
                                                </span>
                                              ) : attr.is_fk ? (
                                                <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[9.5px] font-medium text-foreground">
                                                  FK
                                                </span>
                                              ) : (
                                                <span className="text-muted-foreground">
                                                  —
                                                </span>
                                              )}
                                            </td>
                                            <td className="px-4 py-2 text-[11px] text-muted-foreground">
                                              {attr.nullable === false
                                                ? 'no'
                                                : 'yes'}
                                            </td>
                                            <td className="px-4 py-2 text-right">
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation()
                                                  deleteAttribute(idx, aIdx)
                                                }}
                                                className="text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
                                              >
                                                <Trash2
                                                  className="inline h-3.5 w-3.5"
                                                  strokeWidth={1.75}
                                                />
                                              </button>
                                            </td>
                                          </tr>
                                        )
                                      )}
                                      {attrCount === 0 && (
                                        <tr>
                                          <td
                                            colSpan={5}
                                            className="px-4 py-4 text-center text-[11.5px] text-muted-foreground"
                                          >
                                            No attributes
                                          </td>
                                        </tr>
                                      )}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                            </div>
                          )
                        })}
                        <ListPagination page={entityPage} />
                      </div>
                    </div>
                  )}

                  {/* ── RELATIONS TABLE (collapsible) ── */}
                  {activeTab === 'relationships' && (
                    <div className="flex-1 overflow-y-auto">
                      <div className="mx-auto max-w-5xl space-y-2.5 p-6">
                        <GraphListSearch label="Relationships" value={relationshipSearch} onChange={setRelationshipSearch}
                          placeholder="Search names, entities, or cardinality" />
                        <div className="studio-panel overflow-hidden">
                          {relationshipPage.total === 0 ? (
                            <div className="py-16 text-center text-[12.5px] text-muted-foreground">
                              {relationshipSearch.trim() ? 'No relationships match your search.' : 'No relationships defined.'}
                            </div>
                          ) : (
                            <div className="divide-y divide-border">
                              {relationshipPage.items.map(
                                ({ rel, idx, src, tgt }) => {
                                  const id =
                                    rel.relationship_id || `rel-${idx}`
                                  const open = expandedRelationshipIds.has(id)
                                  return (
                                    <div key={id}>
                                      <div className="flex items-center justify-between gap-3 px-4 py-3">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setExpandedRelationshipIds(
                                              (prev) => {
                                                const next = new Set(prev)
                                                if (next.has(id)) next.delete(id)
                                                else next.add(id)
                                                return next
                                              }
                                            )
                                          }}
                                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                        >
                                          {open ? (
                                            <ChevronDown
                                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                              strokeWidth={2}
                                            />
                                          ) : (
                                            <ChevronRight
                                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                              strokeWidth={2}
                                            />
                                          )}
                                          <span className="truncate text-[12px] text-foreground">
                                            {src}
                                          </span>
                                          <ArrowRight
                                            className="h-3 w-3 shrink-0 text-muted-foreground"
                                            strokeWidth={2}
                                          />
                                          <span className="truncate text-[12px] text-foreground">
                                            {tgt}
                                          </span>
                                          <span className="shrink-0 rounded-md border border-border bg-muted px-1.5 py-0 text-[10px] text-muted-foreground">
                                            {rel.cardinality || '1:N'}
                                          </span>
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            deleteRelationship(idx)
                                          }}
                                          className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                                        >
                                          <Trash2
                                            className="h-3.5 w-3.5"
                                            strokeWidth={1.75}
                                          />
                                        </button>
                                      </div>
                                      {open && (
                                        <div className="grid grid-cols-2 gap-x-6 gap-y-2 border-t border-border bg-muted px-11 py-3.5 text-[11.5px]">
                                          <div>
                                            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                              Source
                                            </div>
                                            <div className="text-foreground">
                                              {src}
                                            </div>
                                          </div>
                                          <div>
                                            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                              Target
                                            </div>
                                            <div className="text-foreground">
                                              {tgt}
                                            </div>
                                          </div>
                                          <div>
                                            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                              Cardinality
                                            </div>
                                            <div className="text-foreground">
                                              {rel.cardinality || '1:N'}
                                            </div>
                                          </div>
                                          <div>
                                            <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                                              Label
                                            </div>
                                            <div className="text-foreground">
                                              {rel.label || '—'}
                                            </div>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )
                                }
                              )}
                            </div>
                          )}
                        </div>
                        <ListPagination page={relationshipPage} />
                      </div>
                    </div>
                  )}
                </div>

                {isAgentOpen && (
                  <ArchitectWorkspace
                    key={selectedOntology.ontology_version_id}
                    ontology={selectedOntology}
                    dirty={dirty}
                    saving={saving}
                    onSaveGraph={handleSaveOntology}
                    onApplyingChange={setApplyingGraph}
                    onOntologyUpdated={(nextOnt) => {
                      if (activeVersion.current !== nextOnt.ontology_version_id || pendingGraph.current) return
                      const normalized = normalizeEntityPositions(nextOnt)
                      setSelectedOntology(normalized)
                      setOntologies((prev) =>
                        prev.map((o) =>
                          o.ontology_version_id ===
                          normalized.ontology_version_id
                            ? normalized
                            : o
                        )
                      )
                      setDirty(false)
                    }}
                    onClose={() => setIsAgentOpen(false)}
                  />
                )}
              </div>
            </>
          )}
        </div>
      )}

      {/* ── MODALS ─────────────────────────────────────────── */}
      <ConfirmDeleteModal open={bulkDeleteOpen} title={`Delete ${selectedEntityIds.length} selected entities?`}
        description="This removes the selected entities and their linked relationships from the saved graph."
        loading={saving} onConfirm={deleteSelectedEntities} onClose={() => setBulkDeleteOpen(false)} />
      {metadataOpen && selectedOntology && (
        <ModalShell onClose={() => setMetadataOpen(false)}>
          <form className="w-full max-w-md" onSubmit={(event) => {
            event.preventDefault()
            const values = new FormData(event.currentTarget)
            recordGraph({
              ...selectedOntology,
              name: String(values.get('name')).trim(),
              domain: String(values.get('domain')).trim(),
              description: String(values.get('description')).trim(),
              version_tag: String(values.get('version')).trim(),
            })
            setMetadataOpen(false)
          }}>
            <ModalHeader title="Ontology settings" subtitle="Set the domain, use case, and version for this graph." onClose={() => setMetadataOpen(false)} />
            <div className="studio-form-grid p-5">
              <label>Ontology name<input name="name" defaultValue={selectedOntology.name} required /></label>
              <label>Version<input name="version" defaultValue={selectedOntology.version_tag} required /></label>
              <label className="studio-form-wide">Domain<input name="domain" defaultValue={selectedOntology.domain} /></label>
              <label className="studio-form-wide">Use case<textarea name="description" rows={4} defaultValue={selectedOntology.description} /></label>
              <div className="studio-form-wide flex gap-2">
                <button type="submit" className="studio-primary">Done</button>
                <button type="button" className="studio-utility" onClick={() => setMetadataOpen(false)}>Cancel</button>
              </div>
            </div>
          </form>
        </ModalShell>
      )}
      {entityModalOpen && (
        <ModalShell onClose={() => setEntityModalOpen(false)}>
          <form onSubmit={saveEntityModal} className="w-full max-w-md">
            <ModalHeader
              title={editingEntityIdx !== null ? 'Edit entity' : 'New entity'}
              subtitle="Define a domain object node on the ontology canvas."
              onClose={() => setEntityModalOpen(false)}
            />
            <div className="space-y-4 p-5 text-[13px]">
              <Field label="Entity Name">
                <input
                  type="text"
                  required
                  autoFocus
                  value={entityNameInput}
                  onChange={(e) => setEntityNameInput(e.target.value)}
                  placeholder="SalesOrder"
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-border"
                />
              </Field>
              <Field label="Description">
                <input
                  type="text"
                  value={entityDescInput}
                  onChange={(e) => setEntityDescInput(e.target.value)}
                  placeholder="Optional domain context"
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-border"
                />
              </Field>
            </div>
            <ModalFooter
              onCancel={() => setEntityModalOpen(false)}
              submitLabel={editingEntityIdx === null ? 'Add entity' : 'Done'}
            />
          </form>
        </ModalShell>
      )}

      {attrModalEntityIdx !== null && (
        <ModalShell onClose={() => setAttrModalEntityIdx(null)}>
          <form onSubmit={saveAttributeModal} className="w-full max-w-md">
            <ModalHeader
              title="Add attribute"
              subtitle="Append a typed field or key constraint to this entity."
              onClose={() => setAttrModalEntityIdx(null)}
            />
            <div className="space-y-4 p-5 text-[13px]">
              <Field label="Attribute Name">
                <input
                  type="text"
                  required
                  autoFocus
                  value={attrName}
                  onChange={(e) => setAttrName(e.target.value)}
                  placeholder="customer_id"
                  className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-border"
                />
              </Field>
              <Field label="Data Type">
                <CustomSelect
                  value={attrType}
                  onChange={setAttrType}
                  options={[
                    'string',
                    'uuid',
                    'integer',
                    'bigint',
                    'numeric',
                    'boolean',
                    'date',
                    'timestamptz',
                    'jsonb',
                  ]}
                />
              </Field>
              <div className="flex flex-wrap gap-4 rounded-xl border border-border/80 bg-muted px-3.5 py-2.5">
                <Checkbox
                  label="Primary key"
                  checked={attrIsPk}
                  onChange={setAttrIsPk}
                />
                <Checkbox
                  label="Foreign key"
                  checked={attrIsFk}
                  onChange={setAttrIsFk}
                />
                <Checkbox
                  label="Nullable"
                  checked={attrNullable}
                  onChange={setAttrNullable}
                />
              </div>
            </div>
            <ModalFooter
              onCancel={() => setAttrModalEntityIdx(null)}
              submitLabel="Add Attribute"
            />
          </form>
        </ModalShell>
      )}

      {relModalOpen && selectedOntology && (
        <ModalShell onClose={() => setRelModalOpen(false)}>
          <form onSubmit={saveRelationshipModal} className="w-full max-w-md">
            <ModalHeader
              title={editingRel ? 'Edit relationship' : 'Add relationship'}
              subtitle="Connect two entities with directional cardinality."
              onClose={() => setRelModalOpen(false)}
            />
            <div className="space-y-4 p-5 text-[13px]">
              <div className="grid grid-cols-2 gap-3">
                <Field label="Source Entity">
                  <CustomSelect
                    value={relSource}
                    onChange={setRelSource}
                    options={selectedOntology.entities.map((e) => e.name)}
                  />
                </Field>
                <Field label="Target Entity">
                  <CustomSelect
                    value={relTarget}
                    onChange={setRelTarget}
                    options={selectedOntology.entities.map((e) => e.name)}
                  />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Cardinality">
                  <CustomSelect
                    value={relCardinality}
                    onChange={setRelCardinality}
                    options={[...new Set(['1:1', '1:N', 'N:1', 'N:M', relCardinality])]}
                  />
                </Field>
                <Field label="Relation Label">
                  <input
                    type="text"
                    value={relLabel}
                    onChange={(e) => setRelLabel(e.target.value)}
                    placeholder="has"
                    className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[12.5px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-border"
                  />
                </Field>
              </div>
              <Field label="Description">
                <textarea value={relDescription} onChange={(event) => setRelDescription(event.target.value)}
                  className="min-h-20 w-full rounded-lg bg-muted/50 px-3 py-2 shadow-sm" />
              </Field>
            </div>
            <ModalFooter
              onCancel={() => setRelModalOpen(false)}
              submitLabel={editingRel ? 'Save relationship' : 'Add relationship'}
            />
          </form>
        </ModalShell>
      )}

      {deleteTarget && (
        <ModalShell onClose={() => !deleting && setDeleteTarget(null)}>
          <div className="w-full max-w-md">
            <div className="flex items-start gap-3.5 p-5">
              <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-foreground">
                <AlertCircle className="h-4 w-4" strokeWidth={2} />
              </div>
              <div>
                <h3 className="text-[14px] font-semibold text-foreground">
                  Delete "{deleteTarget.name}"?
                </h3>
                <p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">
                  This permanently removes this ontology version along with all
                  entities and relationships.
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-border/80 bg-muted px-5 py-3">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="h-8 rounded-lg border border-border bg-background px-3.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={handleConfirmDelete}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-slate-900 px-3.5 text-[12px] font-medium text-white shadow-xs transition-colors hover:bg-slate-800 disabled:opacity-60"
              >
                {deleting && <Loader2 className="h-3 w-3 animate-spin" />}
                Delete
              </button>
            </div>
          </div>
        </ModalShell>
      )}
    </div>
  )
}

/* ────────────────────────────────────────────────────────────
   SMOOTH INTERACTIVE MINIMAP (CLICK + DRAG SCRUBBING)
   ──────────────────────────────────────────────────────────── */
function Minimap({
  entities,
  selectedEntityIds,
  getEntityPos,
  getCardHeight,
  pan,
  zoom,
  canvasRef,
  onPanChange,
  onClose,
}: {
  entities: OntologyEntity[]
  selectedEntityIds: string[]
  getEntityPos: (ent: OntologyEntity, idx: number) => { x: number; y: number }
  getCardHeight: (ent: OntologyEntity, idx: number) => number
  pan: { x: number; y: number }
  zoom: number
  canvasRef: React.RefObject<HTMLDivElement | null>
  onPanChange: (nextPan: { x: number; y: number }) => void
  onClose: () => void
}) {
  const mapContainerRef = useRef<HTMLDivElement>(null)
  const isScrubbingRef = useRef(false)

  const bounds = useMemo(() => {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity
    entities.forEach((ent, i) => {
      const pos = getEntityPos(ent, i)
      const h = getCardHeight(ent, i)
      if (pos.x < minX) minX = pos.x
      if (pos.y < minY) minY = pos.y
      if (pos.x + CARD_W > maxX) maxX = pos.x + CARD_W
      if (pos.y + h > maxY) maxY = pos.y + h
    })
    const pad = 120
    return {
      minX: minX - pad,
      minY: minY - pad,
      w: Math.max(800, maxX - minX + pad * 2),
      h: Math.max(520, maxY - minY + pad * 2),
    }
  }, [entities, getEntityPos, getCardHeight])

  const scale = Math.min(MINIMAP_W / bounds.w, MINIMAP_H / bounds.h)
  const clientW = canvasRef.current?.clientWidth || 1000
  const clientH = canvasRef.current?.clientHeight || 700
  const vpX = (-pan.x / zoom - bounds.minX) * scale
  const vpY = (-pan.y / zoom - bounds.minY) * scale
  const vpW = Math.max(16, (clientW / zoom) * scale)
  const vpH = Math.max(12, (clientH / zoom) * scale)

  const scrubToPointer = useCallback(
    (clientX: number, clientY: number) => {
      if (!mapContainerRef.current) return
      const rect = mapContainerRef.current.getBoundingClientRect()
      const clickX = Math.max(0, Math.min(MINIMAP_W, clientX - rect.left))
      const clickY = Math.max(0, Math.min(MINIMAP_H, clientY - rect.top))
      const targetWorldX = bounds.minX + clickX / scale
      const targetWorldY = bounds.minY + clickY / scale
      const cw = canvasRef.current?.clientWidth || 1000
      const ch = canvasRef.current?.clientHeight || 700
      onPanChange({
        x: Math.round(cw / 2 - targetWorldX * zoom),
        y: Math.round(ch / 2 - targetWorldY * zoom),
      })
    },
    [bounds, scale, zoom, canvasRef, onPanChange]
  )

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    isScrubbingRef.current = true
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    scrubToPointer(e.clientX, e.clientY)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRef.current) return
    e.stopPropagation()
    scrubToPointer(e.clientX, e.clientY)
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isScrubbingRef.current) return
    e.stopPropagation()
    isScrubbingRef.current = false
    try {
      ;(e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId)
    } catch {}
  }

  return (
    <div className="studio-panel studio-graph-minimap">
      <div className="flex items-center justify-between px-2.5 py-2">
        <span className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
          <MapIcon size={12} aria-hidden="true" /> Canvas overview
        </span>
        <button
          type="button"
          onClick={onClose}
          aria-label="Hide canvas overview"
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="h-3 w-3" strokeWidth={2.25} />
        </button>
      </div>
      <div
        ref={mapContainerRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{ width: MINIMAP_W, height: MINIMAP_H }}
        className="studio-graph-minimap-map relative cursor-grab active:cursor-grabbing select-none touch-none"
      >
        {entities.map((ent, idx) => {
          const pos = getEntityPos(ent, idx)
          const cardH = getCardHeight(ent, idx)
          const x = (pos.x - bounds.minX) * scale
          const y = (pos.y - bounds.minY) * scale
          const w = Math.max(10, CARD_W * scale)
          const h = Math.max(4, cardH * scale)
          const isSel = selectedEntityIds.includes(ent.entity_id || String(idx))
          return (
            <div
              key={ent.entity_id || idx}
              style={{ left: x, top: y, width: w, height: h }}
              className="studio-graph-minimap-node pointer-events-none absolute"
              data-selected={isSel}
            />
          )
        })}
        <div
          style={{ left: vpX, top: vpY, width: vpW, height: vpH }}
          className="studio-graph-selection pointer-events-none absolute"
        />
      </div>
    </div>
  )
}

/* ────────────────────────────────────────────────────────────
   PRIMITIVES (ELEVATED ROUNDED MODALS)
   ──────────────────────────────────────────────────────────── */
function ModalShell({
  children,
  onClose,
}: {
  children: React.ReactNode
  onClose: () => void
}) {
  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/30 p-4 backdrop-blur-[2px]"
      style={{ fontFamily: FONT_STACK }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md overflow-hidden rounded-2xl border border-border bg-background shadow-2xl"
      >
        {children}
      </div>
    </div>
  )
}

function ModalHeader({
  title,
  subtitle,
  onClose,
}: {
  title: string
  subtitle?: string
  onClose: () => void
}) {
  return (
    <div className="flex items-start justify-between border-b border-border px-5 py-4">
      <div>
        <h3 className="text-[14.5px] font-semibold tracking-[-0.01em] text-foreground">
          {title}
        </h3>
        {subtitle && (
          <p className="mt-0.5 text-[12px] text-muted-foreground">{subtitle}</p>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" strokeWidth={2} />
      </button>
    </div>
  )
}

function ModalFooter({
  onCancel,
  submitLabel,
}: {
  onCancel: () => void
  submitLabel: string
}) {
  return (
    <div className="flex justify-end gap-2 border-t border-border/80 bg-muted px-5 py-3">
      <button
        type="button"
        onClick={onCancel}
        className="h-8 rounded-lg border border-border bg-background px-3.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
      >
        Cancel
      </button>
      <button
        type="submit"
        className="h-8 rounded-lg bg-slate-900 px-3.5 text-[12px] font-medium text-white shadow-xs transition-colors hover:bg-slate-800"
      >
        {submitLabel}
      </button>
    </div>
  )
}

function Field({
  label,
  children,
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div>
      <label className="mb-1.5 block text-[11.5px] font-medium text-foreground">
        {label}
      </label>
      {children}
    </div>
  )
}

function Checkbox({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-foreground">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 rounded accent-slate-900"
      />
      {label}
    </label>
  )
}

/* ────────────────────────────────────────────────────────────
   AGENT WORKSPACE
   ──────────────────────────────────────────────────────────── */
interface ChatTurn {
  id: string
  role: 'user' | 'assistant' | 'error' | 'summary'
  content: string
  failedPrompt?: string
  request?: string
  documentIds?: string[]
  feedback?: ResponseFeedback
  planData?: any
  timestamp: number
}

interface ChatSession extends OntologyChatSession {
  turns: ChatTurn[]
}

const makeGraphSession = (): ChatSession => ({ ...makeOntologySession(), turns: [] })

function ArchitectWorkspace({
  ontology,
  dirty,
  saving,
  onSaveGraph,
  onApplyingChange,
  onOntologyUpdated,
  onClose,
}: {
  ontology: OntologyModel
  dirty: boolean
  saving: boolean
  onSaveGraph: () => Promise<OntologyModel | undefined>
  onApplyingChange: (applying: boolean) => void
  onOntologyUpdated: (ont: OntologyModel) => void
  onClose: () => void
}) {
  const history = useOntologyChatSessions(ontology.ontology_version_id, 'graph', makeGraphSession)
  const { active: activeSession, current: sessionsRef, sync: syncSessions } = history
  const [historyRailOpen, setHistoryRailOpen] = useState(false)
  const [isExpanded, setIsExpanded] = useState(false)
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const [documentIds, setDocumentIds] = useState<string[]>([])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [summarizing, setSummarizing] = useState(false)
  const [applyingPlanId, setApplyingPlanId] = useState<string | null>(null)

  const feedRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setTimeout(() => inputRef.current?.focus(), 60)
  }, [])

  const turns = activeSession?.turns || []

  useEffect(() => {
    if (feedRef.current)
      feedRef.current.scrollTop = feedRef.current.scrollHeight
  }, [turns.length, busy])

  const appendTurn = (
    sessionId: string,
    turn: ChatTurn,
    maybeTitle?: string
  ) => {
    syncSessions(sessionsRef.current.map((sess) => {
      if (sess.id !== sessionId) return sess
      const nextTitle =
        maybeTitle && sess.turns.length === 0
          ? maybeTitle.slice(0, 36) + (maybeTitle.length > 36 ? '…' : '')
          : sess.title
      return {
        ...sess,
        title: nextTitle,
        updatedAt: Date.now(),
        turns: [...sess.turns, turn],
      }
    }))
  }

  const handleClearChat = () => {
    if (!activeSession || activeSession.turns.length === 0) return
    if (!confirm('Clear this conversation?')) return
    syncSessions(
      sessionsRef.current.map((s) =>
        s.id === activeSession.id
          ? { ...s, turns: [], updatedAt: Date.now() }
          : s
      )
    )
  }

  const handleCopyTurn = async (content: string, turnId: string) => {
    try {
      await navigator.clipboard.writeText(content)
    } catch {
      return
    }
    setCopiedTurnId(turnId)
    setTimeout(
      () => setCopiedTurnId((cur) => (cur === turnId ? null : cur)),
      1800
    )
  }

  const sendPrompt = async (rawPrompt?: string, regenerate?: ChatTurn) => {
    const promptText = (rawPrompt ?? input).trim()
    if (!promptText || busy || summarizing || applyingPlanId || activeSession.archived) return
    const selectedDocuments = regenerate ? regenerate.documentIds ?? [] : documentIds
    let sessId = activeSession.id
    const existingTurns = regenerate ? turns.slice(0, turns.findIndex((turn) => turn.id === regenerate.id)) : turns
    const beforeRequest = regenerate && existingTurns.at(-1)?.role === 'user' ? existingTurns.slice(0, -1) : existingTurns
    const context = beforeRequest.filter((turn) => turn.role === 'user' || turn.role === 'summary')
    if (!rawPrompt) setInput('')
    const sent: ChatTurn | undefined = regenerate ? undefined : {
      id: crypto.randomUUID(), role: 'user', content: promptText, timestamp: Date.now(),
    }
    if (sent) appendTurn(sessId, sent, promptText)
    setBusy(true)
    try {
      if (dirty && !await onSaveGraph()) throw new Error('The graph could not sync. Resolve the autosave error and resend your request.')
      let chatContext = context
      if (!regenerate && needsContinuation(context.map(({ content }) => content), promptText)) {
        const summary = await summarizeUserRequests(context.map(({ content }) => content))
        chatContext = [{ id: crypto.randomUUID(), role: 'summary', content: summary, timestamp: Date.now() }]
        if (sent) {
          syncSessions(sessionsRef.current.map((session) => session.id === sessId
            ? { ...session, turns: session.turns.filter((turn) => turn.id !== sent.id) }
            : session))
          sessId = history.openFresh({ ...makeOntologySession(`${activeSession.title.slice(0, 40)} · continued`),
            chatProject: activeSession.chatProject, turns: [...chatContext, sent] }).id
        }
      }
      const historyPayload = chatContext.slice(-11).map(({ role, content }) => ({ role, content }))

      const res = await ontologyApi.agentGenerate({
        project_id: ontology.project_id,
        prompt: promptText,
        ontology_name: ontology.name,
        domain: ontology.domain,
        target_ontology_id: ontology.ontology_version_id,
        chat_history: historyPayload,
        mode: 'plan',
        document_ids: selectedDocuments.length ? selectedDocuments : undefined,
      })

      if (res?.status === 'ERROR' || res?.error) {
        appendTurn(sessId, {
          id: `err-${Date.now()}`,
          role: 'error',
          content: res.error || 'Request failed.',
          failedPrompt: promptText,
          timestamp: Date.now(),
        })
        return
      }
      if (res?.ontology && res?.status === 'SUCCESS')
        onOntologyUpdated(res.ontology)

      const sourceNote = res.sources?.length
        ? '\n\n### Sources\n\n' + res.sources.map((source) => `- [${source.citation}] ${source.title}`).join('\n')
        : selectedDocuments.length && res.sources ? '\n\nNo indexed excerpts were found for this request.' : ''
      const replyText =
        (res?.response_markdown && res.response_markdown.trim()) ||
        (res?.message && res.message.trim()) ||
        'Done.'

      const reply: ChatTurn = {
        id: crypto.randomUUID(), role: 'assistant', content: replyText + sourceNote,
        request: promptText, documentIds: selectedDocuments,
        planData: res?.status === 'PLAN_READY' ? res.plan_data : undefined,
        timestamp: Date.now(),
      }
      if (regenerate) {
        syncSessions(sessionsRef.current.map((session) => session.id === sessId
          ? { ...session, turns: session.turns.map((turn) => turn.id === regenerate.id ? reply : turn) }
          : session))
      } else {
        appendTurn(sessId, reply)
      }
    } catch (err: any) {
      appendTurn(sessId, {
        id: `err-${Date.now()}`,
        role: 'error',
        content: err?.message || 'Request failed.',
        failedPrompt: promptText,
        timestamp: Date.now(),
      })
    } finally {
      setBusy(false)
    }
  }

  const handleApprovePlan = async (turn: ChatTurn) => {
    if (!turn.planData || activeSession.archived || applyingPlanId || dirty || busy || saving) return
    setApplyingPlanId(turn.id)
    onApplyingChange(true)
    try {
      const res = await ontologyApi.applyAgentPlan({
        project_id: ontology.project_id,
        plan_data: turn.planData,
        target_ontology_id: ontology.ontology_version_id,
      })
      if (res?.ontology) onOntologyUpdated(res.ontology)
      const next = sessionsRef.current.map((sess) =>
        sess.id !== activeSession.id
          ? sess
          : {
              ...sess,
              turns: sess.turns.map((t) =>
                t.id === turn.id
                  ? {
                      ...t,
                      planData: undefined,
                      content: `${t.content}\n\n_Proposal applied._`,
                    }
                  : t
              ),
            }
      )
      syncSessions(next)
    } catch (error) {
      appendTurn(activeSession.id, {
        id: `err-${Date.now()}`, role: 'error',
        content: error instanceof Error ? error.message : 'Could not apply the proposal.',
        timestamp: Date.now(),
      })
    } finally {
      setApplyingPlanId(null)
      onApplyingChange(false)
    }
  }

  const handleSummarize = async () => {
    if (!activeSession || turns.length < 2 || summarizing) return
    setSummarizing(true)
    try {
      const historyPayload = turns
        .filter((t) => t.role === 'user' || t.role === 'assistant')
        .map((t) => ({ role: t.role, content: t.content }))
      const res = await ontologyApi.summarizeChat({
        chat_history: historyPayload,
      })
      appendTurn(activeSession.id, {
        id: `sum-${Date.now()}`,
        role: 'summary',
        content: res?.summary || 'Summarized.',
        timestamp: Date.now(),
      })
    } catch (error) {
      appendTurn(activeSession.id, {
        id: `err-${Date.now()}`, role: 'error',
        content: error instanceof Error ? error.message : 'Could not summarize this conversation.',
        timestamp: Date.now(),
      })
    } finally {
      setSummarizing(false)
    }
  }

  return (
    <div
      style={{ fontFamily: FONT_STACK }}
      className={
        isExpanded
          ? 'studio-chat-workspace fixed inset-0 z-50 flex flex-col bg-background text-foreground'
          : 'studio-chat-workspace studio-architect-panel relative flex h-full shrink-0 flex-col bg-background text-foreground'
      }
    >
      <header className="studio-architect-header">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setHistoryRailOpen((v) => !v)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            title="Sessions"
            aria-label="Toggle chat sessions"
            aria-expanded={historyRailOpen}
          >
            {historyRailOpen ? (
              <PanelLeftClose className="h-3.5 w-3.5" strokeWidth={2} />
            ) : (
              <PanelLeftOpen className="h-3.5 w-3.5" strokeWidth={2} />
            )}
          </button>
          <div className="min-w-0">
            <StudioWordmark />
            <h2 className="truncate text-[11px] text-muted-foreground">Ask AI · {ontology.name}</h2>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={handleSummarize} title="Summarize chat" aria-label="Summarize chat"
            className="studio-utility" disabled={turns.length < 2 || summarizing || busy || !!activeSession.archived}>
            {summarizing ? <Loader2 size={14} className="animate-spin" /> : <Layers size={14} />}
          </button>
          <button
            type="button"
            disabled={turns.length === 0 || busy || !!activeSession.archived}
            onClick={handleClearChat}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            title="Clear"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded((v) => !v)}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            title={isExpanded ? 'Collapse' : 'Expand'}
          >
            {isExpanded ? (
              <Shrink className="h-3.5 w-3.5" strokeWidth={2} />
            ) : (
              <Expand className="h-3.5 w-3.5" strokeWidth={2} />
            )}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            title="Close"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </div>
      </header>

      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {historyRailOpen && (
          <>
            <button type="button" aria-label="Close chat history" onClick={() => setHistoryRailOpen(false)} className="absolute inset-0 z-10 bg-slate-950/10" />
            <div className="studio-architect-history">
              <OntologyChatSessions sessions={history.sessions} activeId={activeSession.id}
                contentMatches={(id, query) => history.sessions.find((session) => session.id === id)?.turns.some((turn) => turn.content.toLowerCase().includes(query)) ?? false}
                disabled={busy || summarizing || !!applyingPlanId}
                onSelect={(id) => { history.setActiveId(id); setHistoryRailOpen(false) }}
                onNew={(chatProject) => { history.openFresh({ ...makeGraphSession(), chatProject }); setInput(''); setHistoryRailOpen(false) }}
                onArchive={history.archive} onDelete={history.remove} />
            </div>
          </>
        )}

        <div className="flex flex-1 flex-col min-w-0">
          <div ref={feedRef} className="studio-chat-feed flex-1 overflow-y-auto" role="log" aria-label="Ask AI conversation">
            <div className="studio-chat-thread">
              {turns.length === 0 ? (
                <div className="studio-chat-entry">
                  <span className="studio-chat-entry-icon"><Workflow size={21} aria-hidden="true" /></span>
                  <h2>What would you like to change?</h2>
                  <p>Explore the ontology or draft changes for review.</p>
                  <OntologyPromptStarters prompts={graphStarterPrompts} disabled={busy || !!activeSession.archived} onSelect={(prompt) => {
                    setInput(prompt)
                    inputRef.current?.focus()
                  }} />
                </div>
              ) : (
                turns.map((turn) => (
                  <ChatBubble
                    key={turn.id}
                    turn={turn}
                    copied={copiedTurnId === turn.id}
                    applyingPlan={applyingPlanId === turn.id}
                    applyDisabled={dirty || busy || !!activeSession.archived}
                    onRegenerate={!busy && !activeSession.archived && turn.role === 'assistant' && (turn.request || turns.slice(0, turns.indexOf(turn)).some((item) => item.role === 'user'))
                      ? () => { void sendPrompt(turn.request || turns.slice(0, turns.indexOf(turn)).reverse().find((item) => item.role === 'user')?.content, turn) }
                      : undefined}
                    onCopy={() => handleCopyTurn(turn.content, turn.id)}
                    onFeedback={(feedback) => syncSessions(sessionsRef.current.map((session) => session.id === activeSession.id
                      ? { ...session, turns: session.turns.map((item) => item.id === turn.id ? { ...item, feedback } : item) }
                      : session))}
                    onApprovePlan={() => handleApprovePlan(turn)}
                    onRestorePrompt={turn.failedPrompt && !busy ? () => {
                      setInput(turn.failedPrompt || '')
                      inputRef.current?.focus()
                    } : undefined}
                  />
                ))
              )}
              {busy && (
                <div className="studio-chat-progress" role="status">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                  Reviewing your request…
                </div>
              )}
            </div>
          </div>

          <form className="studio-architect-composer" onSubmit={(event) => { event.preventDefault(); void sendPrompt() }}>
            <div className="studio-chat-composer-inner">
            {history.error && <p role="alert" className="studio-knowledge-error">{history.error}</p>}
            {activeSession.archived && <p className="mb-2 text-xs text-muted-foreground">Restore this chat to send more messages.</p>}
            {pickerOpen && <OntologyDocumentPicker ontologyId={ontology.ontology_version_id} selected={documentIds}
              onClose={() => setPickerOpen(false)} onApply={(ids) => { setDocumentIds(ids); setPickerOpen(false) }} />}
            {dirty && <p className="mb-2 text-xs text-muted-foreground">Ask AI will wait for graph changes to sync.</p>}
            <div className="studio-chat-prompt studio-chat-prompt-compact">
              <button type="button" className="studio-chat-attachment" onClick={() => setPickerOpen(true)} disabled={busy}
                aria-label={documentIds.length ? `Context documents (${documentIds.length} selected)` : 'Select context documents'} title="Select context documents">
                <FileText size={17} />{!!documentIds.length && <span>{documentIds.length}</span>}
              </button>
              <textarea
                ref={inputRef}
                aria-label="Message Ask AI"
                readOnly={!!activeSession.archived}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
                rows={1}
                maxLength={8000}
                placeholder="Ask about the graph or describe a change"
                className="w-full resize-none bg-transparent px-3 pb-1.5 pt-2.5 text-[12.5px] leading-relaxed text-foreground placeholder:text-muted-foreground outline-none"
              />
                  <button
                    type="submit"
                    aria-label="Send graph request"
                    disabled={!input.trim() || busy || summarizing || !!applyingPlanId || !!activeSession.archived}
                    className="studio-architect-button studio-chat-send"
                  >
                    {busy ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Send className="h-3 w-3" strokeWidth={2} />
                    )}
                  </button>
            </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}

/* ────────────────────────────────────────────────────────────
   CHAT BUBBLE
   ──────────────────────────────────────────────────────────── */
function ChatBubble({
  turn,
  copied,
  applyingPlan,
  applyDisabled,
  onCopy,
  onApprovePlan,
  onRestorePrompt,
  onRegenerate,
  onFeedback,
}: {
  turn: ChatTurn
  copied: boolean
  applyingPlan: boolean
  applyDisabled: boolean
  onCopy: () => void
  onApprovePlan: () => void
  onRestorePrompt?: () => void
  onRegenerate?: () => void
  onFeedback: (value: ResponseFeedback | undefined) => void
}) {
  if (turn.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="studio-architect-user-turn">
          <div className="whitespace-pre-wrap break-words">{turn.content}</div>
        </div>
      </div>
    )
  }

  if (turn.role === 'error') {
    return (
      <div className="studio-architect-error" role="alert">
        <div className="flex items-start gap-2">
          <AlertCircle
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-foreground"
            strokeWidth={2}
          />
          <div className="min-w-0 flex-1 break-words">
            {turn.content}
            {onRestorePrompt && <button type="button" className="mt-1.5 block font-medium text-primary hover:underline" onClick={onRestorePrompt}>
              Edit and resend
            </button>}
          </div>
        </div>
      </div>
    )
  }

  if (turn.role === 'summary') {
    return (
      <div className="rounded-xl border border-border bg-muted px-3.5 py-2.5">
        <div className="mb-1 flex items-center gap-1.5 text-[9.5px] uppercase tracking-wider text-muted-foreground">
          <Layers className="h-3 w-3" strokeWidth={2} />
          Summary
        </div>
        <OntologyChatMarkdown content={turn.content} />
      </div>
    )
  }

  return (
    <div className="studio-architect-reply">
      <div className="studio-architect-reply-header">
        <Workflow size={16} className="text-primary" aria-hidden="true" />
        <span className="text-[13px] font-semibold text-foreground">{ARCHITECT_NAME}</span>
      </div>
      <OntologyChatMarkdown content={turn.content} />
      {turn.planData && (
        <div className="mt-2">
          <button
            type="button"
            onClick={onApprovePlan}
            disabled={applyingPlan || applyDisabled}
            className="studio-architect-button mt-2"
          >
            {applyingPlan ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Check className="h-3 w-3" strokeWidth={2.5} />
            )}
            {applyingPlan ? 'Applying…' : 'Apply proposal'}
          </button>
        </div>
      )}
      <OntologyResponseActions copied={copied} canRegenerate={!!onRegenerate} feedback={turn.feedback}
        onCopy={onCopy} onRegenerate={() => onRegenerate?.()} onFeedback={onFeedback} />
    </div>
  )
}
