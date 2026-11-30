import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { ListPagination, useListPage } from '@/components/ListPagination'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { transformationsApi, type Transformation } from '@/lib/transformations-api'

export const Route = createFileRoute('/(platfrom)/transformations/')({ component: TransformationsPage })

function TransformationsPage() {
  const [items, setItems] = useState<Transformation[]>()
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [revision, setRevision] = useState(0)
  const query = search.trim().toLowerCase()
  const page = useListPage((items ?? []).filter(item => `${item.label} ${item.key} ${item.description}`.toLowerCase().includes(query)), query)

  useEffect(() => {
    let current = true
    setError('')
    transformationsApi.list({ mapping_only: true }).then(
      data => { if (current) setItems(data) },
      err => { if (current) setError(err.message) },
    )
    return () => { current = false }
  }, [revision])

  const fieldClass = 'w-full rounded-md bg-background px-3 py-2 text-sm shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-primary'
  return (
    <div className="mx-auto max-w-6xl space-y-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-semibold">Transformations</h1><p className="text-sm text-muted-foreground">Create reusable functions for mapped columns.</p></div>
        <Link to="/transformations/new" className="studio-utility">New transformation</Link>
      </header>
      <div>
        <section className="studio-panel min-w-0 space-y-3 p-5">
          <h2 className="font-semibold">Mapping function library</h2>
          <input aria-label="Search functions" className={fieldClass} value={search} onChange={event => setSearch(event.target.value)} placeholder="Search functions" />
          {error && <p role="alert" className="text-sm text-destructive">{error} <button type="button" className="underline" onClick={() => setRevision(value => value + 1)}>Retry</button></p>}
          {!items && !error && <WorkspaceLoading label="Loading functions…" />}
          {items && !page.total && <p className="text-sm text-muted-foreground">No matching functions.</p>}
          <ul className="divide-y divide-border">
            {page.items.map(item => <li key={item.transform_id} className="py-3">
              <div className="flex items-start justify-between gap-3 text-sm"><strong>{item.label}</strong><span className="text-xs text-muted-foreground">{item.is_system ? 'Built-in' : 'Custom'}</span></div>
              {(item.dsl_expression || item.description) && <p className="mt-1 break-words text-xs text-muted-foreground">{item.dsl_expression || item.description}</p>}
            </li>)}
          </ul>
          <ListPagination page={page} />
        </section>
      </div>
    </div>
  )
}
