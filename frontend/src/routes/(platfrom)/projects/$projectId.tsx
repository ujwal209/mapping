import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { ProjectForm, projectGroups } from '../../../components/ProjectForm'
import { useEffect, useState } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { activeProjectStorage, projectsApi, type ProjectItem, type ProjectUpdatePayload } from '../../../lib/api/projectsApi'

export const Route = createFileRoute('/(platfrom)/projects/$projectId')({
  component: ProjectDetails,
})

function ProjectDetails() {
  const { projectId } = Route.useParams()
  const navigate = useNavigate()
  const [editing, setEditing] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [saving, setSaving] = useState(false)
  const [mutationError, setMutationError] = useState('')
  const [result, setResult] = useState<{
    projectId: string
    project?: ProjectItem
    error?: string
  }>()

  useEffect(() => {
    setEditing(false)
    setConfirmDelete(false)
    setMutationError('')
    let active = true
    projectsApi.get(projectId).then(
      (project) => {
        if (active) setResult({ projectId, project })
      },
      (error: unknown) => {
        if (active) {
          setResult({
            projectId,
            error: error instanceof Error ? error.message : 'Could not load project.',
          })
        }
      },
    )
    return () => { active = false }
  }, [projectId])

  const current = result?.projectId === projectId ? result : undefined
  const project = current?.project

  async function save(payload: ProjectUpdatePayload) {
    if (saving) return
    setSaving(true)
    setMutationError('')
    try {
      const updated = await projectsApi.update(projectId, payload)
      if (updated.lifecycle_state !== 'ACTIVE' && activeProjectStorage.get() === projectId) activeProjectStorage.clear()
      setResult({ projectId, project: updated })
      setEditing(false)
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not update project.')
    } finally {
      setSaving(false)
    }
  }

  async function remove() {
    setSaving(true)
    setMutationError('')
    try {
      await projectsApi.remove(projectId)
      if (activeProjectStorage.get() === projectId) activeProjectStorage.clear()
      await navigate({ to: '/projects' })
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not delete project.')
    } finally {
      setSaving(false)
    }
  }

  async function restore() {
    if (saving) return
    setSaving(true)
    setMutationError('')
    try {
      const restored = await projectsApi.restore(projectId)
      setResult({ projectId, project: restored })
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not restore project.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="studio-project-page">
      <Link to="/projects" className="text-sm font-medium text-primary">Back to projects</Link>
      {!current && <WorkspaceLoading label="Loading project…" layout="form" />}
      {current?.error && <p role="alert">{current.error}</p>}
      {project && (
        <>
          <header className="studio-project-heading">
            <div>
              <h1>{editing ? 'Edit project' : project.name}</h1>
              <p>{editing ? project.name : `${project.lifecycle_state === 'ARCHIVED' ? 'Deleted' : project.lifecycle_state ?? 'Active'} · ${project.project_id}`}</p>
            </div>
            {!editing && !confirmDelete && (
              <div className="flex flex-wrap gap-2">
                {project.lifecycle_state === 'ACTIVE' && <Link to="/dashboard" onClick={() => activeProjectStorage.set(projectId)} className="studio-primary">Open workspace</Link>}
                {project.lifecycle_state === 'ARCHIVED' ? (
                  <button type="button" className="studio-primary" disabled={saving} onClick={restore}>{saving ? 'Restoring…' : 'Restore project'}</button>
                ) : (
                  <>
                    <button type="button" className="studio-utility" onClick={() => setEditing(true)}>Edit project</button>
                    <button type="button" className="studio-utility" onClick={() => setConfirmDelete(true)}>Delete project</button>
                  </>
                )}
              </div>
            )}
          </header>
          {mutationError && <p role="alert" className="text-sm text-destructive">{mutationError}</p>}
          {confirmDelete && (
            <div className="studio-panel studio-form-section space-y-3" role="alert">
              <p>Remove this project from active workspaces? Linked records are retained and the project can be restored.</p>
              <div className="flex gap-2">
                <button type="button" className="studio-danger" disabled={saving} onClick={remove}>{saving ? 'Deleting…' : 'Delete project'}</button>
                <button type="button" className="studio-utility" disabled={saving} onClick={() => setConfirmDelete(false)}>Cancel</button>
              </div>
            </div>
          )}
          {editing ? (
            <ProjectForm project={project} busy={saving} onSave={save} onCancel={() => setEditing(false)} />
          ) : (
            <>
              {projectGroups.map(({ title, fields }) => (
                <section key={title} className="studio-panel studio-form-section">
                  <h2>{title}</h2>
                  <dl className="studio-form-grid">
                    {fields.map(([key, label]) => {
                      const value = project[key]
                      return <div key={key} className={key === 'description' ? 'studio-form-wide' : undefined}><dt>{label}</dt><dd>{Array.isArray(value) ? value.join(', ') || '—' : value ?? '—'}</dd></div>
                    })}
                  </dl>
                </section>
              ))}
              <section className="studio-panel studio-form-section">
                <h2>Record information</h2>
                <dl className="studio-form-grid">
                  <div><dt>Project ID</dt><dd>{project.project_id}</dd></div>
                  <div><dt>Tenant</dt><dd>{project.tenant_id}</dd></div>
                  <div><dt>Created by</dt><dd>{project.created_by_email || project.created_by || '—'}</dd></div>
                  <div><dt>Created</dt><dd>{typeof project.created_at === 'number' ? new Date(project.created_at * 1000).toLocaleString() : project.created_at || '—'}</dd></div>
                </dl>
              </section>
            </>
          )}
        </>
      )}
    </section>
  )
}
