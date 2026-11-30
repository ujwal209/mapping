import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useState, type ReactNode } from 'react'
import { ArrowRight } from 'lucide-react'
import { ListPagination, useListPage } from './ListPagination'
import { Link } from '@tanstack/react-router'
import { CustomSelect } from './CustomSelect'
import { ontologyApi, type OntologyModel } from '../lib/api/ontologiesApi'
import { activeProjectStorage } from '../lib/api/projectsApi'

export function OntologyKnowledgeScope({ versionId, onSelect, children }: {
  versionId?: string
  onSelect: (id: string) => void
  children: (ontology: OntologyModel, selector: ReactNode) => ReactNode
}) {
  const [ontologies, setOntologies] = useState<OntologyModel[]>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const projectId = activeProjectStorage.get()

  const [query, setQuery] = useState('')
  const search = query.trim().toLowerCase()
  const options = useListPage((ontologies ?? []).filter(item =>
    `${item.name} ${item.version_tag} ${item.domain ?? ''}`.toLowerCase().includes(search)), `${projectId}:${search}`)

  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    setError('')
    ontologyApi.list(projectId).then((items) => {
      if (!cancelled) setOntologies(items.filter((item) => item.project_id === projectId))
    }).catch((failure: unknown) => {
      if (!cancelled) setError(failure instanceof Error ? failure.message : 'Could not load ontologies.')
    })
    return () => { cancelled = true }
  }, [projectId, revision])

  if (error) return <section className="studio-knowledge"><p role="alert">{error}</p><button type="button" className="studio-utility mt-2" onClick={() => setRevision((value) => value + 1)}>Retry</button></section>
  if (!ontologies) return <WorkspaceLoading label="Loading ontology library…" embedded />
  if (!ontologies.length) return <section className="studio-knowledge"><p>Create an ontology in this project to use its knowledge base.</p><Link className="studio-utility mt-2" to="/ontology/new">New ontology</Link></section>
  const active = versionId ? ontologies.find((item) => item.ontology_version_id === versionId) : ontologies.length === 1 ? ontologies[0] : undefined
  const selector = <CustomSelect label="Ontology version" placeholder="Select an ontology" value={active?.ontology_version_id ?? ''}
    options={ontologies.map((item) => ({ value: item.ontology_version_id, label: `${item.name} · v${item.version_tag}` }))} onChange={onSelect} />
  if (!active) return (
    <section className="studio-knowledge space-y-4">
      <h1 className="text-2xl font-semibold">Choose an ontology</h1>
      {versionId && <p role="status" className="text-sm text-muted-foreground">This ontology is unavailable in the active project.</p>}
      <input aria-label="Search ontologies" value={query} onChange={event => setQuery(event.target.value)}
        placeholder="Search name, version, or domain" className="min-h-10 w-full max-w-sm rounded-md bg-card px-3 text-sm shadow-sm" />
      <div className="studio-panel divide-y divide-border/50">
        {options.items.map(item => <button key={item.ontology_version_id} type="button"
          onClick={() => onSelect(item.ontology_version_id)}
          className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left hover:bg-muted">
          <span className="min-w-0 break-words"><strong className="block text-sm">{item.name}</strong>
            <small className="text-muted-foreground">{item.version_tag}{item.domain ? ` · ${item.domain}` : ''}</small></span>
          <ArrowRight size={16} className="shrink-0 text-primary" />
        </button>)}
        {!options.total && <p className="p-4 text-sm text-muted-foreground">No ontologies match your search.</p>}
        <ListPagination page={options} />
      </div>
    </section>
  )
  return children(active, selector)
}
