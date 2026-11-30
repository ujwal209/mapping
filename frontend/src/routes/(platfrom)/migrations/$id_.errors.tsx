import { createFileRoute } from '@tanstack/react-router'
import { MigrationDiagnostics } from '@/components/MigrationDiagnostics'
import { resolveProjectId } from '@/lib/api-config'

export const Route = createFileRoute('/(platfrom)/migrations/$id_/errors')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string } => ({
    project_id: typeof search.project_id === 'string' ? search.project_id : undefined,
  }),
  component: Page,
})

function Page() {
  const { id } = Route.useParams()
  return <MigrationDiagnostics key={id} runId={id} projectId={resolveProjectId(Route.useSearch().project_id)} section="errors" />
}
