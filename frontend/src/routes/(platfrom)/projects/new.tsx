import { useState } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ProjectForm } from '../../../components/ProjectForm'
import { activeProjectStorage, projectsApi, type CreateProjectPayload } from '../../../lib/api/projectsApi'

export const Route = createFileRoute('/(platfrom)/projects/new')({ component: NewProjectPage })

function NewProjectPage() {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save(payload: CreateProjectPayload) {
    setBusy(true)
    setError('')
    try {
      const created = await projectsApi.create(payload)
      activeProjectStorage.set(created.project_id)
      await navigate({ to: '/projects/$projectId', params: { projectId: created.project_id } })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create project.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="studio-project-page">
      <Link to="/projects" className="text-sm text-primary">Back to projects</Link>
      <header><h1>New project</h1><p>Define the scope, plan, and governance for your migration.</p></header>
      {error && <p role="alert">{error}</p>}
      <ProjectForm busy={busy} onSave={save} onCancel={() => navigate({ to: '/projects' })} />
    </section>
  )
}
