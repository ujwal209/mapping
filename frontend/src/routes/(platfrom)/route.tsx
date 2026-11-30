import { WORKSPACE_OPEN_TIMEOUT_MS } from '@/lib/api/client'
import { auditApi } from '@/lib/api/auditApi'
import { ActiveProjectContext } from '@/components/ActiveProjectContext'
import { ProjectSwitcher } from '@/components/ProjectSwitcher'
import { StudioWordmark, ThemeToggle } from '@/components/StudioIdentity'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useState } from 'react'
import { createFileRoute, Link, Outlet, redirect, useNavigate, useRouterState } from '@tanstack/react-router'
import { Activity, ArrowRight, BookOpen, ChevronDown, Database, FolderKanban, GitBranch, LayoutGrid, LogOut, Menu, MessageSquare, Plus, Rocket, ScrollText, ShieldCheck, Upload } from 'lucide-react'
import { tokenStorage, type UserProfileResponse } from '../../lib/authApi'
import { activeProjectStorage, projectsApi, type ProjectItem } from '../../lib/api/projectsApi'

export const Route = createFileRoute('/(platfrom)')({
  beforeLoad: ({ location }) => {
    if (typeof window !== 'undefined' && !tokenStorage.get()) {
      throw redirect({ to: '/login', search: { redirect: location.href } })
    }
  },
  component: PlatformLayout,
})

const sections = [
  { to: '/dashboard', label: 'Overview', icon: LayoutGrid },
  { to: '/projects', label: 'Projects', icon: FolderKanban },
  { to: '/connectors', label: 'Connectors', icon: Database },
  { to: '/ontology', label: 'Ontology', icon: GitBranch },
  { to: '/schema-mapping', label: 'Schema Mapping', icon: GitBranch },
  { to: '/transformations', label: 'Transformations', icon: GitBranch },
  { to: '/migrations', label: 'Migrations', icon: Rocket },
  { to: '/logs', label: 'Logs', icon: Activity },
  { to: '/audit', label: 'Audit log', icon: ScrollText },
] as const
const ontologySubpages = [
  { to: '/ontology/knowledge', label: 'Knowledge Base', icon: BookOpen },
  { to: '/ontology/upload', label: 'Upload PDF', icon: Upload },
  { to: '/ontology/ask-kb', label: 'Ask KB', icon: MessageSquare },
] as const

function PlatformLayout() {
  const navigate = useNavigate()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const ontologyVersion = useRouterState({ select: (state) =>
    typeof state.location.search.version_id === 'string' ? state.location.search.version_id : undefined })
  const ontologyPage = ontologySubpages.find((page) => page.to === pathname.replace(/\/$/, ''))
  const askKbPage = ontologyPage?.to === '/ontology/ask-kb'
  const [profile, setProfile] = useState<UserProfileResponse | null>(null)
  const [ready, setReady] = useState(false)
  const section = sections.find(({ to }) => pathname === to || pathname.startsWith(to + '/') || (to === '/schema-mapping' && pathname.startsWith('/table-matching')))

  useEffect(() => {
    if (!tokenStorage.get()) {
      navigate({ to: '/login', search: { redirect: window.location.pathname + window.location.search } })
      return
    }
    try {
      const saved = localStorage.getItem('ms_user_profile')
      if (saved) setProfile(JSON.parse(saved))
    } catch {
      // A cached profile is optional for the workspace.
    }
    setReady(true)
    const expire = () => {
      setReady(false)
      setProfile(null)
      navigate({
        to: '/login', replace: true,
        search: { expired: true, redirect: window.location.pathname + window.location.search },
      })
    }
    window.addEventListener('ms:session-expired', expire)
    return () => window.removeEventListener('ms:session-expired', expire)
  }, [navigate])

  function signOut() {
    void auditApi.signOut().catch(() => undefined)
    setReady(false)
    tokenStorage.clear()
    activeProjectStorage.clear()
    localStorage.removeItem('ms_user_profile')
    navigate({ to: '/login', search: { email: '', verified: false, reset: false } })
  }

  const [projects, setProjects] = useState<ProjectItem[]>()
  const [selected, setSelected] = useState<string | null>(null)
  const [projectError, setProjectError] = useState(false)
  const [revision, setRevision] = useState(0)
  const [menuOpen, setMenuOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  useEffect(() => {
    const mobile = window.matchMedia('(max-width: 760px)')
    const expand = () => { if (mobile.matches) setSidebarCollapsed(false) }
    mobile.addEventListener('change', expand)
    return () => mobile.removeEventListener('change', expand)
  }, [])
  const isProjectsPage = section?.to === '/projects'
  const isAccountLogPage = section?.to === '/audit' || section?.to === '/logs'
  const active = projects?.find((project) => project.project_id === selected)

  useEffect(() => {
    if (!ready) return
    const refresh = () => setRevision((value) => value + 1)
    const sync = () => {
      const id = activeProjectStorage.get()
      setSelected(id)
      if (id && !projects?.some((project) => project.project_id === id)) refresh()
    }
    window.addEventListener('ms:active-project-changed', sync)
    window.addEventListener('ms:projects-changed', refresh)
    return () => {
      window.removeEventListener('ms:active-project-changed', sync)
      window.removeEventListener('ms:projects-changed', refresh)
    }
  }, [ready, projects])

  useEffect(() => {
    if (!ready) return
    const request = new AbortController()
    setProjectError(false)
    projectsApi.list(AbortSignal.any([request.signal, AbortSignal.timeout(WORKSPACE_OPEN_TIMEOUT_MS)])).then(
      (list) => {
        if (request.signal.aborted) return
        const activeProjects = list.filter((project) => project.project_id !== 'proj-default' && project.lifecycle_state !== 'ARCHIVED' && project.lifecycle_state !== 'SUSPENDED')
        setProjects(activeProjects)
        setSelected(activeProjectStorage.get())
      },
      () => { if (!request.signal.aborted && tokenStorage.get()) setProjectError(true) },
    )
    return () => request.abort()
  }, [ready, revision])

  useEffect(() => {
    if (projects?.length === 0 && !isProjectsPage && !isAccountLogPage) navigate({ to: '/projects/new', replace: true })
  }, [projects, isProjectsPage, isAccountLogPage, navigate])

  return (
    <div className={`studio-app studio-sidebar-layout${sidebarCollapsed ? ' is-sidebar-collapsed' : ''}`}>
      <aside className="studio-sidebar">
        <div className="studio-sidebar-brand">
          <Link className="studio-wordmark" to={active ? '/dashboard' : '/projects'}><StudioWordmark /></Link>
          <button type="button" className="studio-sidebar-desktop-toggle" aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed} onClick={() => setSidebarCollapsed(value => !value)}><Menu size={18} /></button>
          <button className="studio-sidebar-toggle" type="button" aria-label="Toggle navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}><Menu size={19} /></button>
        </div>
        <div className={menuOpen ? 'studio-sidebar-body is-open' : 'studio-sidebar-body'}>
          {!!projects?.length && <ProjectSwitcher projects={projects} active={active} compact={sidebarCollapsed}
            onNavigate={() => setMenuOpen(false)}
            onSelect={value => {
              activeProjectStorage.set(value)
              setMenuOpen(false)
              void navigate({ to: '/dashboard' })
            }} />}
          <div className="studio-nav-caption">Workspace</div>
          <nav aria-label="Workspace">
            {sections.filter(item => item.to !== '/audit' || profile?.role === 'Admin').map(({ to, label, icon: Icon }) => {
              const groupLinks = to === '/ontology' ? [
                { to: '/ontology/new', label: 'New ontology', icon: Plus }, ...ontologySubpages,
              ] as const : to === '/connectors' ? [{ to: '/connectors/new', label: 'New connector', icon: Plus }] as const
                : to === '/schema-mapping' ? [{ to: '/table-matching/discover', label: 'New schema mapping', icon: Plus }] as const
                : to === '/transformations' ? [{ to: '/transformations/new', label: 'New transformation', icon: Plus }] as const
                : to === '/projects' ? [{ to: '/projects/new', label: 'New project', icon: Plus }] as const
                : to === '/migrations' ? [
                  { to: '/migrations/new', label: 'New migration', icon: Plus },
                  { to: '/migrations/validation-errors', label: 'Validation errors', icon: ShieldCheck },
                ] as const : [];
              const normalized = pathname.replace(/\/$/, '');
              const groupActive = section?.to === to;
              const rootLabel = to === '/ontology' ? 'Ontology registry' : to === '/projects' ? 'All projects'
                : to === '/migrations' ? 'Migration runs' : to === '/connectors' ? 'All connectors'
                : to === '/schema-mapping' ? 'Mapping sets' : 'All transformations';
              if (!groupLinks.length || sidebarCollapsed) return (
                <Link key={to} to={to} title={label} aria-label={label} onClick={() => setMenuOpen(false)}
                  aria-current={groupActive ? 'page' : undefined}><Icon size={17} /><span className="studio-nav-label">{label}</span></Link>
              );
              return <details key={`${to}:${groupActive}`} className="studio-nav-group" open={groupActive || undefined}>
                <summary title={label}><Icon size={17} />{label}<ChevronDown size={14} className="studio-nav-chevron" /></summary>
                <div className="studio-sidebar-ontology-links">
                  <Link to={to} search={to === '/ontology' ? {} : undefined} onClick={() => setMenuOpen(false)}
                    aria-current={groupActive && !groupLinks.some(item => item.to === normalized) ? 'page' : undefined}>{rootLabel}</Link>
                  {groupLinks.map(({ to: page, label: title, icon: SubIcon }) => (
                    <Link key={page} to={page} search={page.startsWith('/ontology/') && page !== '/ontology/new' ? { version_id: ontologyVersion } : undefined}
                      onClick={() => setMenuOpen(false)} aria-current={normalized === page ? 'page' : undefined}>
                      <SubIcon size={15} />{title}
                    </Link>
                  ))}
                </div>
              </details>;
            })}
          </nav>
          {ready && (
            <div className="studio-sidebar-footer">
              <span className="studio-avatar" aria-hidden="true">{profile?.full_name?.trim()[0]?.toUpperCase() || 'M'}</span>
              <div><strong>{profile?.full_name || 'Workspace account'}</strong>{profile?.email && <small>{profile.email}</small>}</div>
              <div className="flex items-center gap-1"><ThemeToggle /><button type="button" onClick={signOut} title="Sign out" aria-label="Sign out"><LogOut size={16} /></button></div>
            </div>
          )}
        </div>
      </aside>
      <div className="studio-content">
      <main className={`studio-workspace studio-sidebar-main${askKbPage ? ' studio-ask-kb-page' : ''}`}>
        {ready && (isProjectsPage || isAccountLogPage || active) ? (
          <>
            <ActiveProjectContext.Provider value={active}>
              <Outlet key={isProjectsPage ? 'projects' : active?.project_id} />
            </ActiveProjectContext.Provider>
          </>
        ) : projectError ? (
          <div role="alert">Could not load projects. <button className="studio-utility" onClick={() => setRevision((value) => value + 1)}>Retry</button></div>
        ) : projects?.length ? (
          <section className="studio-workspace-gate">
            <div className="studio-gate-icon"><FolderKanban size={23} /></div>
            <h1>Select a project</h1>
            <p>Choose a project in the sidebar to open {section?.label ?? 'the workspace'}.</p>
            <Link className="studio-utility" to="/projects">View projects <ArrowRight size={15} /></Link>
          </section>
        ) : <WorkspaceLoading />}
      </main>
      </div>
    </div>
  )
}
