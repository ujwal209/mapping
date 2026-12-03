import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { ArrowRight, Plus } from 'lucide-react'
import { MappingRegistryActions } from '@/components/MappingRegistryActions'
import { ListPagination, useListPage } from '@/components/ListPagination'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { resolveProjectId } from '@/lib/api-config'
import { pairMappingApi, type PairMappingSet } from '@/lib/pair-mapping-api'

export const Route = createFileRoute('/(platfrom)/schema-mapping/')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string } => ({
    project_id: typeof search.project_id === 'string' ? search.project_id : undefined,
  }),
  component: SchemaMappings,
})

function SchemaMappings() {
  const projectId = resolveProjectId(Route.useSearch().project_id)
  const [sets, setSets] = useState<PairMappingSet[]>()
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const search = query.trim().toLowerCase()
  const displayed = useListPage((sets ?? []).filter(set =>
    [set.name, set.set_id, set.version_tag, set.status].some(value => value?.toLowerCase().includes(search)),
  ), `${projectId}:${search}`)

  useEffect(() => {
    if (!projectId) return
    let active = true
    setSets(undefined)
    setError('')
    pairMappingApi.list(projectId).then(
      data => { if (active) setSets(data) },
      error => { if (active) setError(error.message) },
    )
    return () => { active = false }
  }, [projectId])

  return <section className="w-full min-w-0 space-y-4 p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">Schema Mapping</h1><p className="text-sm text-muted-foreground">Review column mappings and their transformations.</p></div>
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/table-matching" search={{ project_id: projectId, view: 'pairs' }} className="studio-utility">Table mappings</Link>
        <Link to="/table-matching/discover" search={{ project_id: projectId }}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">
          <Plus size={16} /> New schema mapping
        </Link>
      </div>
    </div>
    <input aria-label="Search schema mappings" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search schema mappings" className="w-full max-w-sm rounded-md bg-card px-3 py-2 text-sm shadow-sm" />
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {!sets && !error && <WorkspaceLoading label="Loading schema mappings…" />}
    {sets && <div className="studio-panel p-4">
      {!displayed.total && <p className="text-sm text-muted-foreground">{query ? 'No mappings match your search.' : 'No schema mappings in this project yet. Select table pairs in Table Mapping to create one.'}</p>}
      {displayed.total > 0 && <div className="overflow-x-auto">
        <table className="w-full min-w-[34rem] text-left text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Mapping</th>
              <th scope="col" className="px-3 py-2 font-medium">Status</th>
              <th scope="col" className="px-3 py-2 font-medium">Table pairs</th>
              <th scope="col" className="px-3 py-2 font-medium">Updated</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {displayed.items.map(set => <tr key={set.set_id} className="hover:bg-muted/50">
              <th scope="row" className="px-3 py-3 font-medium">
                <Link to="/schema-mapping/$id" params={{ id: set.set_id }} search={{ project_id: projectId }}
                  className="break-all hover:underline">{set.name || set.set_id}</Link>
                <div className="mt-1 text-xs font-normal text-muted-foreground">{set.version_tag}</div>
              </th>
              <td className="px-3 py-3 capitalize">{set.status.toLowerCase()}</td>
              <td className="px-3 py-3 tabular-nums">{set.pairs.length}</td>
              <td className="whitespace-nowrap px-3 py-3 text-muted-foreground">{new Date(set.updated_at * 1000).toLocaleDateString()}</td>
              <td className="px-3 py-3 text-right"><div className="flex flex-wrap items-start justify-end gap-2">
                <Link to="/schema-mapping/$id" params={{ id: set.set_id }} search={{ project_id: projectId }}
                  aria-label={`Open ${set.name || set.set_id}`} className="studio-utility inline-flex items-center gap-1">
                  Open <ArrowRight size={14} />
                </Link>
                <MappingRegistryActions name={set.name || set.set_id}
                  onRename={async name => {
                    const updated = await pairMappingApi.rename(set.set_id, name)
                    setSets(current => current?.map(item => item.set_id === set.set_id ? updated : item)
                      .sort((left, right) => right.updated_at - left.updated_at))
                  }}
                  onDelete={async () => {
                    await pairMappingApi.delete(set.set_id)
                    setSets(current => current?.filter(item => item.set_id !== set.set_id))
                  }} />
              </div></td>
            </tr>)}
          </tbody>
        </table>
      </div>}
      <ListPagination page={displayed} />
    </div>}
  </section>
}
