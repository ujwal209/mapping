import { useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Link } from '@tanstack/react-router'
import { ChevronDown, Search } from 'lucide-react'
import type { ProjectItem } from '@/lib/api/projectsApi'

export function ProjectSwitcher({ projects, active, compact, onSelect, onNavigate }: {
  projects: ProjectItem[]
  active?: ProjectItem
  compact: boolean
  onSelect: (id: string) => void
  onNavigate: () => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const normalized = query.trim().toLowerCase()
  const filtered = projects.filter(project => `${project.name} ${project.domain ?? ''}`.toLowerCase().includes(normalized))
  const ordered = [...filtered.filter(project => project.project_id === active?.project_id),
    ...filtered.filter(project => project.project_id !== active?.project_id)]
  const [limit, setLimit] = useState(30)
  const close = () => { setOpen(false); setQuery(''); setLimit(30) }

  return <Popover.Root open={open} onOpenChange={next => next ? setOpen(true) : close()}>
    <Popover.Trigger className={`studio-project-switcher ${compact ? 'is-compact' : ''}`}
      aria-label={active ? `Switch project, current project ${active.name}` : 'Select a project'} title={active?.name || 'Select a project'}>
      {compact && <span className="text-sm font-semibold">{active?.name.trim().charAt(0).toUpperCase() || "P"}</span>}
      {!compact && <><span className="min-w-0 flex-1 text-left">
        <span className="block text-[11px] text-muted-foreground">Active project</span>
        <strong className="block truncate text-sm">{active?.name || 'Select a project'}</strong>
      </span><ChevronDown size={15} className="shrink-0 text-muted-foreground" /></>}
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side={compact ? 'right' : 'bottom'} align="start" sideOffset={8} className="z-50">
        <Popover.Popup className="studio-project-menu">
          <Popover.Title className="sr-only">Switch project</Popover.Title>
          <div className="relative m-2">
            <Search size={15} className="pointer-events-none absolute left-3 top-2.5 text-muted-foreground" />
            <input aria-label="Search projects" placeholder="Search projects" className="w-full rounded-md bg-muted py-2 pl-9 pr-3 text-sm"
              value={query} onChange={event => { setQuery(event.target.value); setLimit(30) }} />
          </div>
          <div className="max-h-[min(40vh,19rem)] overflow-auto px-2 pb-2">
            {ordered.slice(0, limit).map(project => {
              const current = project.project_id === active?.project_id
              return <button key={project.project_id} type="button" aria-current={current ? 'true' : undefined}
                className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-muted ${current ? 'bg-primary/8' : ''}`}
                onClick={() => { close(); if (!current) onSelect(project.project_id); else onNavigate() }}>
                <span className="min-w-0 flex-1"><strong className="block truncate text-sm">{project.name}</strong>
                  {project.domain && <small className="block truncate text-muted-foreground">{project.domain}</small>}
                </span>
                {current && <span className="shrink-0 text-xs font-medium text-primary">Active</span>}
              </button>
            })}
            {!ordered.length && <p className="px-2 py-3 text-sm text-muted-foreground">No projects match your search.</p>}
            {ordered.length > limit && <button type="button" className="w-full px-2 py-2 text-left text-sm text-primary" onClick={() => setLimit(value => value + 30)}>Show more projects</button>}
          </div>
          <div className="flex flex-wrap justify-between gap-2 border-t border-border/60 p-2">
            <Link className="studio-utility" to="/projects" onClick={() => { close(); onNavigate() }}>All projects</Link>
            <Link className="studio-utility inline-flex items-center gap-1 text-primary" to="/projects/new"
              onClick={() => { close(); onNavigate() }}>New project</Link>
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>
}
