import { createFileRoute } from '@tanstack/react-router'
import { MappingWorkflowEditor } from '../table-matching/$id'

export const Route = createFileRoute('/(platfrom)/schema-mapping/$id')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string; review?: boolean } => ({
    project_id: typeof search.project_id === 'string' ? search.project_id : undefined,
    review: search.review === true ? true : undefined,
  }),
  component: SchemaMappingEditor,
})

function SchemaMappingEditor() {
  const { id } = Route.useParams()
  const { project_id, review } = Route.useSearch()
  return <MappingWorkflowEditor setId={id} project={project_id} mode="schema" review={review} />
}
