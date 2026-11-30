import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useState, type ReactNode } from 'react'
import { BookOpen, FileText, Upload } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import { ConfirmDeleteModal } from './ConfirmDeleteModal'
import { ListPagination, useListPage } from './ListPagination'
import { ontologyApi, type OntologyDocument } from '../lib/api/ontologiesApi'

export function OntologyKnowledgeBase({ ontologyId, name, selector }: { ontologyId: string; name: string; selector: ReactNode }) {
  const [documents, setDocuments] = useState<OntologyDocument[]>([])
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<OntologyDocument | null>(null)
  const [search, setSearch] = useState('')
  const page = useListPage(documents.filter((doc) => `${doc.title} ${doc.file_name ?? ''}`.toLowerCase().includes(search.trim().toLowerCase())), search)

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    ontologyApi.documents(ontologyId, request.signal).then(
      (items) => { if (!request.signal.aborted) setDocuments(items) },
      (err: unknown) => {
        if (!request.signal.aborted) setError(err instanceof Error ? err.message : 'Could not load documents.')
      },
    ).finally(() => { if (!request.signal.aborted) setLoading(false) })
    return () => request.abort()
  }, [ontologyId, revision])

  async function remove() {
    if (!selected || busy) return
    setBusy(true)
    setError('')
    try {
      await ontologyApi.removeDocument(ontologyId, selected.document_id)
      setDocuments((items) => items.filter((item) => item.document_id !== selected.document_id))
      setSelected(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove document.')
      setSelected(null)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="studio-knowledge" aria-label="Ontology knowledge base">
      <header>
        <div className="studio-knowledge-mark"><BookOpen size={18} /></div>
        <div><h1>Knowledge Base</h1><p>{name} · PDF references for this ontology</p></div>
        <div className="studio-knowledge-page-actions">
          <div className="studio-knowledge-selector">{selector}</div>
          <Link to="/ontology/upload" search={{ version_id: ontologyId }} className="studio-architect-button"><Upload size={15} /> Upload PDF</Link>
        </div>
      </header>
      {error && <div role="alert" className="studio-knowledge-error">{error}{!documents.length && <button type="button" onClick={() => { setError(''); setRevision(revision + 1) }}>Reload documents</button>}</div>}
      <div className="studio-knowledge-library">
        <section className="studio-panel studio-document-table">
          <div className="studio-document-table-header">
            <h2>Documents</h2>
            <input aria-label="Search uploaded documents" placeholder="Search documents" value={search} onChange={(event) => setSearch(event.target.value)} />
          </div>
          <div className="overflow-x-auto">
            <table className="studio-project-table">
              <thead><tr><th scope="col">Document</th><th scope="col">Type</th><th scope="col">Excerpts</th><th scope="col">Actions</th></tr></thead>
              <tbody>
                {loading && <tr><td colSpan={4}><WorkspaceLoading label="Loading documents…" embedded /></td></tr>}
                {!loading && !page.items.length && <tr><td colSpan={4}>{documents.length ? 'No matching documents.' : 'Upload a PDF to add it to this ontology.'}</td></tr>}
                {!loading && page.items.map((item) => {
                  const filename = item.file_name || item.title
                  const extension = filename.match(/\.([a-z0-9]+)$/i)?.[1]?.toUpperCase()
                  const type = item.document_type ? item.document_type.toLowerCase() : extension || 'Document'
                  return (
                    <tr key={item.document_id}>
                      <td><div className="studio-document-name">
                        <span className="studio-document-icon" data-pdf={extension === 'PDF'} aria-hidden="true"><FileText size={17} /></span>
                        <div><strong>{item.title}</strong>{filename !== item.title && <small>{filename}</small>}{(item.metadata?.owner || item.metadata?.department || item.metadata?.version) && <small>{[item.metadata.owner, item.metadata.department, item.metadata.version && `v${item.metadata.version}`].filter(Boolean).join(' · ')}</small>}</div>
                      </div></td>
                      <td className="capitalize">{type}</td>
                      <td>{item.chunk_count}{!item.search_ready && <small className="block text-muted-foreground">Re-upload for Ask KB</small>}</td>
                      <td><button type="button" className="studio-utility" disabled={busy} aria-label={`Remove ${item.title}`} onClick={() => setSelected(item)}>Remove</button></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <ListPagination page={page} />
        </section>
      </div>
      <ConfirmDeleteModal open={selected !== null} title={`Remove "${selected?.title ?? ''}"?`}
        description="This removes the document and its searchable excerpts from this ontology."
        loading={busy} onConfirm={remove} onClose={() => setSelected(null)} />
    </section>
  )
}
