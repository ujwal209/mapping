import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { CustomSelect } from '@/components/CustomSelect'
import { useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ArrowUpRight, ChevronLeft, ChevronRight, Plus, Search } from 'lucide-react'
import { activeProjectStorage, projectsApi, type ProjectFilter, type ProjectItem } from '../../../lib/api/projectsApi'

export const Route = createFileRoute('/(platfrom)/projects/')({ component: ProjectsPage })

const filters: { value: ProjectFilter; label: string }[] = [
  { value: 'CURRENT', label: 'All projects' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'SUSPENDED', label: 'Suspended' },
  { value: 'ARCHIVED', label: 'Deleted' },
]

function ProjectsPage() {
  const [rows, setRows] = useState<ProjectItem[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [size, setSize] = useState(25)
  const [status, setStatus] = useState<ProjectFilter>('CURRENT')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(new Set<string>())
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [active, setActive] = useState<string | null>(null)

  useEffect(() => {
    const sync = () => setActive(activeProjectStorage.get())
    sync()
    window.addEventListener('ms:active-project-changed', sync)
    return () => window.removeEventListener('ms:active-project-changed', sync)
  }, [])

  useEffect(() => {
    if (search.trim() === query) return
    const timer = window.setTimeout(() => {
      setQuery(search.trim())
      setPage(1)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [search, query])

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setError('')
    projectsApi.page(page, size, status, query, AbortSignal.any([request.signal, AbortSignal.timeout(8000)]))
      .then(({ items, total }) => {
        if (request.signal.aborted) return
        const last = Math.max(1, Math.ceil(total / size))
        if (page > last) {
          setPage(last)
          return
        }
        setRows(items)
        setTotal(total)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (request.signal.aborted) return
        setRows([])
        setTotal(0)
        setLoading(false)
        setError(err instanceof Error ? err.message : 'Could not load projects.')
      })
    return () => request.abort()
  }, [page, size, status, query, revision])

  const pages = Math.max(1, Math.ceil(total / size))
  const allSelected = rows.length > 0 && rows.every(({ project_id }) => selected.has(project_id))
  const someSelected = !allSelected && rows.some(({ project_id }) => selected.has(project_id))

  function toggle(ids: string[], checked: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) checked ? next.add(id) : next.delete(id)
      return next
    })
  }

  async function applyBulk() {
    if (busy || selected.size === 0) return
    setBusy(true)
    setNotice('')
    const ids = [...selected]
    const failed = new Set<string>()
    const restore = status === 'ARCHIVED'
    for (let offset = 0; offset < ids.length; offset += 4) {
      const batch = ids.slice(offset, offset + 4)
      const results = await Promise.allSettled(batch.map((id) =>
        restore ? projectsApi.restore(id, false) : projectsApi.remove(id, false),
      ))
      results.forEach((result, index) => {
        if (result.status === 'rejected') failed.add(batch[index])
      })
    }
    const count = ids.length - failed.size
    const currentActive = activeProjectStorage.get()
    if (!restore && currentActive && selected.has(currentActive) && !failed.has(currentActive)) activeProjectStorage.clear()
    if (count) window.dispatchEvent(new Event('ms:projects-changed'))
    setSelected(failed)
    setNotice(`${count} ${count === 1 ? 'project' : 'projects'} ${restore ? 'restored' : 'deleted'}.${failed.size ? ` ${failed.size} failed and remain selected for retry.` : ''}`)
    setConfirming(false)
    setBusy(false)
    setRevision((value) => value + 1)
  }

  return (
    <section className="studio-project-page">
      <header className="studio-project-heading">
        <div><h1>Projects</h1><p>Manage migration workspaces, ownership, and delivery plans.</p></div>
        <Link to="/projects/new" className="studio-primary"><Plus size={16} /> New project</Link>
      </header>
      <div className="studio-panel studio-project-table-panel" aria-busy={loading || busy}>
        <div className="studio-project-toolbar">
          <div className="studio-project-filters" aria-label="Filter by project status">
            {filters.map(({ value, label }) => (
              <button key={value} type="button" disabled={busy || confirming} aria-pressed={status === value} onClick={() => {
                setStatus(value)
                setPage(1)
                setSelected(new Set())
                setNotice('')
              }}>{label}</button>
            ))}
          </div>
          <label className="studio-project-search"><Search size={16} /><input aria-label="Search projects" value={search} maxLength={120} disabled={busy || confirming} placeholder="Search projects" onChange={(event) => {
            setSearch(event.target.value)
            setSelected(new Set())
          }} /></label>
        </div>
        {selected.size > 0 && (
          <div className="studio-bulk-bar">
            <strong>{selected.size} selected</strong>
            <button type="button" disabled={busy || confirming} onClick={() => setSelected(new Set())}>Clear selection</button>
            {!confirming && <button type="button" className="studio-utility" onClick={() => setConfirming(true)}>{status === 'ARCHIVED' ? 'Restore selected' : 'Delete selected'}</button>}
          </div>
        )}
        {confirming && (
          <div className="studio-bulk-bar" role="group" aria-label="Confirm bulk action">
            <span>{status === 'ARCHIVED' ? 'Restore the selected projects?' : 'Delete the selected projects? Linked records will be retained.'}</span>
            <button type="button" className={status === 'ARCHIVED' ? 'studio-primary' : 'studio-danger'} disabled={busy} onClick={applyBulk}>{busy ? 'Applying…' : 'Confirm'}</button>
            <button type="button" className="studio-utility" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
          </div>
        )}
        {notice && <p className="studio-project-message" role="status">{notice}</p>}
        {error && <div className="studio-project-message" role="alert">{error} <button type="button" className="text-primary" onClick={() => setRevision((value) => value + 1)}>Retry</button></div>}
        <div className="studio-project-table-scroll">
          <table className="studio-project-table">
            <thead><tr>
              <th scope="col"><input type="checkbox" aria-label="Select all projects on this page" checked={allSelected} ref={(input) => { if (input) input.indeterminate = someSelected }} disabled={loading || busy || confirming || !rows.length} onChange={(event) => toggle(rows.map(({ project_id }) => project_id), event.target.checked)} /></th>
              <th scope="col">Project</th><th scope="col">Status</th><th scope="col">Domain</th><th scope="col">Owners</th><th scope="col">Target cutover</th><th scope="col"><span className="sr-only">Actions</span></th>
            </tr></thead>
            <tbody>
              {loading ? <tr><td colSpan={7}><WorkspaceLoading label="Loading projects…" embedded /></td></tr> : !rows.length ? (
                <tr><td colSpan={7}>{error ? 'Project list unavailable.' : 'No projects match this view.'}</td></tr>
              ) : rows.map((project) => (
                <tr key={project.project_id} data-selected={selected.has(project.project_id)}>
                  <td><input type="checkbox" aria-label={`Select ${project.name}`} checked={selected.has(project.project_id)} disabled={busy || confirming} onChange={(event) => toggle([project.project_id], event.target.checked)} /></td>
                  <td><Link className="studio-project-name" to="/projects/$projectId" params={{ projectId: project.project_id }}>{project.name}</Link>{project.project_id === active && <span className="studio-project-active">Current workspace</span>}</td>
                  <td>{project.lifecycle_state === 'ARCHIVED' ? 'Deleted' : project.lifecycle_state === 'SUSPENDED' ? 'Suspended' : 'Active'}</td>
                  <td>{project.domain || '—'}</td><td>{project.owners?.join(', ') || '—'}</td><td>{project.target_cutover_date || '—'}</td>
                  <td><Link to="/projects/$projectId" params={{ projectId: project.project_id }} aria-label={`Open ${project.name}`}><ArrowUpRight size={16} /></Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <footer className="studio-project-pagination">
          <span>{total ? `${(page - 1) * size + 1}–${Math.min(page * size, total)} of ${total} projects` : '0 projects'}</span>
          <div className="studio-rows-select"><span>Rows</span><CustomSelect value={String(size)} label="Rows per page" options={['10', '25', '50', '100']} disabled={busy || confirming} onChange={(value) => { setSize(Number(value)); setPage(1) }} /></div>
          <button className="studio-utility" type="button" aria-label="Previous page" disabled={page <= 1 || loading || busy || confirming} onClick={() => setPage(page - 1)}><ChevronLeft size={16} /></button>
          <button className="studio-utility" type="button" aria-label="Next page" disabled={page >= pages || loading || busy || confirming} onClick={() => setPage(page + 1)}><ChevronRight size={16} /></button>
        </footer>
      </div>
    </section>
  )
}
