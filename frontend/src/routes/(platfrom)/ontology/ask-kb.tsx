import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { OntologyKnowledgeChat } from '../../../components/OntologyKnowledgeChat'
import { OntologyKnowledgeScope } from '../../../components/OntologyKnowledgeScope'

export const Route = createFileRoute('/(platfrom)/ontology/ask-kb')({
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
      {(ontology, selector) => <OntologyKnowledgeChat key={ontology.ontology_version_id} ontologyId={ontology.ontology_version_id} name={ontology.name} ontologyControl={selector} />}
    </OntologyKnowledgeScope>
  )
}
