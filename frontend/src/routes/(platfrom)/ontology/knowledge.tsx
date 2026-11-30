import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { OntologyKnowledgeBase } from '../../../components/OntologyKnowledgeBase'
import { OntologyKnowledgeScope } from '../../../components/OntologyKnowledgeScope'

export const Route = createFileRoute('/(platfrom)/ontology/knowledge')({
  validateSearch: (search: Record<string, unknown>) => ({
    version_id: typeof search.version_id === 'string' && search.version_id.trim() ? search.version_id : undefined,
  }),
  component: KnowledgePage,
})

function KnowledgePage() {
  const { version_id } = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  return (
    <OntologyKnowledgeScope versionId={version_id} onSelect={(id) => { void navigate({ search: { version_id: id } }) }}>
      {(ontology, selector) => <OntologyKnowledgeBase key={ontology.ontology_version_id} ontologyId={ontology.ontology_version_id} name={ontology.name} selector={selector} />}
    </OntologyKnowledgeScope>
  )
}
